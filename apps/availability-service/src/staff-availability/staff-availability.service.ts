import { publishEvent, StaffAvailabilityChangedEvent, type StaffAvailabilityChangedPayload } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import {
  BaseError,
  ConditionalWriteConflictError,
  ForbiddenError,
  LambdaRequest,
  ValidationError,
} from '@api-hub/utils';
import { z } from 'zod';

import { getAuthenticatedUserId, isAdminCaller } from '../auth/access';
import {
  VENDOR_MEMBERSHIP_ROLE,
  getVendorMembershipResolver,
  type VendorMembershipResolver,
} from '../auth/vendor-membership.client';
import { INVENTORY_MODE } from '../capacity-inventory/domain/constants';
import { getCapacityInventoryRepository, type CapacityInventoryRepository } from '../capacity-inventory/repositories/capacity-inventory.repository';
import { getCapacityGenerationService, type CapacityGenerationService } from '../capacity-inventory/services/capacity-generation.service';
import { isValidDate } from '../domain/time';
import { ensureAvailabilityEventPlatform } from '../events/configure-availability-event-platform';
import { pathParam, queryValue } from '../utils/request';
import {
  STAFF_AVAILABILITY_ENTITY,
  STAFF_AVAILABILITY_HISTORY_ENTITY,
  STAFF_AVAILABILITY_NOTE_MAX,
  STAFF_AVAILABILITY_STATUS,
  STAFF_UNAVAILABILITY_REASON,
  StaffAvailabilityDay,
  StaffAvailabilityKeys,
  StaffAvailabilityPolicy,
  StaffAvailabilityRecord,
  businessToday,
  isDeclarableDate,
  rangeDates,
  toDay,
} from './staff-availability';
import {
  StaffAvailabilityRepository,
  getStaffAvailabilityRepository,
} from './staff-availability.repository';
import {
  VendorRosterUnavailableError,
  getVendorRosterGateway,
  type RosterStaff,
  type VendorRosterGateway,
} from './vendor-roster.client';

const logger = createLogger({ service: 'staff-availability', redactPII: true });

export const DeclareAvailabilitySchema = z.object({
  status: z.enum([STAFF_AVAILABILITY_STATUS.AVAILABLE, STAFF_AVAILABILITY_STATUS.UNAVAILABLE]),
  reason: z.enum([
    STAFF_UNAVAILABILITY_REASON.LEAVE,
    STAFF_UNAVAILABILITY_REASON.SICK,
    STAFF_UNAVAILABILITY_REASON.PERSONAL,
    STAFF_UNAVAILABILITY_REASON.OTHER,
  ]).optional(),
  note: z.string().trim().max(STAFF_AVAILABILITY_NOTE_MAX).optional(),
  /** Revision the caller last read. Omit only when the day has never been declared. */
  expectedRevision: z.number().int().positive().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.status === STAFF_AVAILABILITY_STATUS.AVAILABLE && (value.reason || value.note)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: 'reason and note apply only to unavailable days' });
  }
});

export type DeclareAvailabilityInput = z.infer<typeof DeclareAvailabilitySchema>;

export interface StaffActor {
  userId: string;
  vendorId: string;
  staffId: string;
}

export interface VendorStaffAvailabilityView {
  vendorId: string;
  fromDate: string;
  toDate: string;
  /** False when Vendor could not supply the crew roster; `notConfirmed` is then not derived. */
  rosterAvailable: boolean;
  days: Array<{
    date: string;
    summary: { available: number; unavailable: number; notConfirmed: number | null };
    staff: Array<StaffAvailabilityDay & { name?: string; crewIds: string[]; onActiveCrew: boolean }>;
  }>;
}

export function staffAvailabilityPolicyFromEnv(source: NodeJS.ProcessEnv = process.env): StaffAvailabilityPolicy {
  const read = (raw: string | undefined, fallback: number, max: number) => {
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 && value <= max ? value : fallback;
  };
  return {
    maxFutureDays: read(source.STAFF_AVAILABILITY_MAX_FUTURE_DAYS, 14, 90),
    maxRangeDays: read(source.STAFF_AVAILABILITY_MAX_RANGE_DAYS, 31, 93),
  };
}

function availabilityError(code: string, message: string, statusCode: number, field?: string, metadata?: Record<string, unknown>) {
  return new BaseError(message, statusCode, code, field ? [{ field, message }] : undefined, { retryable: false, metadata });
}

async function publishAvailabilityChange(change: StaffAvailabilityChangedPayload): Promise<void> {
  if (process.env.STAFF_AVAILABILITY_EVENTS_ENABLED !== 'true') return;
  ensureAvailabilityEventPlatform();
  await publishEvent(StaffAvailabilityChangedEvent, change, {
    idempotencyKey: `staff-availability:${change.vendorId}:${change.staffId}:${change.date}:${change.aggregateVersion}`,
  });
}

export class StaffAvailabilityService {
  constructor(
    private readonly repository: StaffAvailabilityRepository = getStaffAvailabilityRepository(),
    private readonly memberships: VendorMembershipResolver = getVendorMembershipResolver(),
    private readonly roster: VendorRosterGateway = getVendorRosterGateway(),
    private readonly policy: StaffAvailabilityPolicy = staffAvailabilityPolicyFromEnv(),
    private readonly now: () => Date = () => new Date(),
    private readonly refreshCapacity: (vendorId: string) => Promise<unknown> = refreshWorkforceCapacity,
    private readonly announce: (change: StaffAvailabilityChangedPayload) => Promise<void> = publishAvailabilityChange,
  ) {}

  /** Staff identity comes only from Vendor membership; path or body ids are never trusted. */
  async resolveStaff(request: LambdaRequest): Promise<StaffActor> {
    const userId = getAuthenticatedUserId(request);
    const membership = await this.memberships.resolve(userId);
    if (membership.role !== VENDOR_MEMBERSHIP_ROLE.STAFF || !membership.vendorId || !membership.staffId) {
      throw availabilityError('STAFF_ACCESS_REQUIRED', 'An active staff membership is required', 403);
    }
    if (!membership.active) {
      throw availabilityError('STAFF_INACTIVE', 'Staff membership is not active', 403);
    }
    return { userId, vendorId: membership.vendorId, staffId: membership.staffId };
  }

  async getMyDay(request: LambdaRequest): Promise<StaffAvailabilityDay> {
    const actor = await this.resolveStaff(request);
    const date = this.requireDate(pathParam(request, 'date'), 'date');
    const record = await this.repository.getDay(actor.vendorId, actor.staffId, date);
    return toDay(actor.staffId, date, record ?? undefined, this.now(), this.policy);
  }

  async listMine(request: LambdaRequest): Promise<{ staffId: string; fromDate: string; toDate: string; days: StaffAvailabilityDay[] }> {
    const actor = await this.resolveStaff(request);
    const { fromDate, toDate, dates } = this.range(request);
    const records = await this.repository.listStaffRange(actor.vendorId, actor.staffId, fromDate, toDate);
    const byDate = new Map(records.map((record) => [record.date, record]));
    const now = this.now();
    return {
      staffId: actor.staffId,
      fromDate,
      toDate,
      days: dates.map((date) => toDay(actor.staffId, date, byDate.get(date), now, this.policy)),
    };
  }

  async declareMyDay(request: LambdaRequest): Promise<StaffAvailabilityDay> {
    const actor = await this.resolveStaff(request);
    const date = this.requireDate(pathParam(request, 'date'), 'date');
    const parsed = DeclareAvailabilitySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new ValidationError('Request validation failed', parsed.error.issues.map((issue) => ({
        field: issue.path.join('.') || undefined,
        message: issue.message,
      })));
    }
    return this.declare(actor, date, parsed.data);
  }

  /** Service-to-service declaration after WhatsApp (or another channel) has identified the staff member. */
  async declareForStaff(input: {
    vendorId: string;
    staffId: string;
    userId: string;
    date: string;
    status: 'available' | 'unavailable';
  }): Promise<StaffAvailabilityDay> {
    const membership = await this.memberships.resolve(input.userId);
    if (
      membership.role !== VENDOR_MEMBERSHIP_ROLE.STAFF
      || !membership.active
      || membership.vendorId !== input.vendorId
      || membership.staffId !== input.staffId
    ) {
      throw availabilityError('STAFF_ACCESS_REQUIRED', 'Staff identity does not match this vendor', 403);
    }
    return this.declare(
      { userId: input.userId, vendorId: input.vendorId, staffId: input.staffId },
      input.date,
      input.status === STAFF_AVAILABILITY_STATUS.UNAVAILABLE
        ? { status: STAFF_AVAILABILITY_STATUS.UNAVAILABLE, reason: STAFF_UNAVAILABILITY_REASON.OTHER }
        : { status: STAFF_AVAILABILITY_STATUS.AVAILABLE },
    );
  }

  async declare(actor: StaffActor, date: string, input: DeclareAvailabilityInput): Promise<StaffAvailabilityDay> {
    const now = this.now();
    if (!isDeclarableDate(date, now, this.policy)) {
      throw availabilityError(
        'AVAILABILITY_DATE_NOT_EDITABLE',
        `Availability can be declared from today up to ${this.policy.maxFutureDays} days ahead`,
        422,
        'date',
      );
    }
    const current = await this.repository.getDay(actor.vendorId, actor.staffId, date);
    if (current && sameDeclaration(current, input)) {
      return toDay(actor.staffId, date, current, now, this.policy);
    }
    if (current && input.expectedRevision !== current.revision) {
      throw availabilityError(
        'AVAILABILITY_REVISION_CONFLICT',
        'Availability changed since it was read; reload and retry',
        409,
        'expectedRevision',
        { currentRevision: current.revision },
      );
    }
    if (!current && input.expectedRevision !== undefined) {
      throw availabilityError('AVAILABILITY_REVISION_CONFLICT', 'Availability has not been declared for this day', 409, 'expectedRevision', { currentRevision: 0 });
    }
    const at = now.toISOString();
    const revision = (current?.revision ?? 0) + 1;
    const unavailable = input.status === STAFF_AVAILABILITY_STATUS.UNAVAILABLE;
    const next: StaffAvailabilityRecord = {
      PK: StaffAvailabilityKeys.staffPk(actor.vendorId, actor.staffId),
      SK: StaffAvailabilityKeys.daySk(date),
      GSI1PK: StaffAvailabilityKeys.vendorIndexPk(actor.vendorId),
      GSI1SK: StaffAvailabilityKeys.vendorIndexSk(date, actor.staffId),
      entityType: STAFF_AVAILABILITY_ENTITY,
      vendorId: actor.vendorId,
      staffId: actor.staffId,
      date,
      status: input.status,
      ...(unavailable && input.reason ? { reason: input.reason } : {}),
      ...(unavailable && input.note ? { note: input.note } : {}),
      revision,
      createdAt: current?.createdAt ?? at,
      updatedAt: at,
      updatedBy: actor.userId,
    };
    try {
      await this.repository.saveDay(next, {
        PK: next.PK,
        SK: StaffAvailabilityKeys.historySk(date, revision),
        entityType: STAFF_AVAILABILITY_HISTORY_ENTITY,
        vendorId: actor.vendorId,
        staffId: actor.staffId,
        date,
        revision,
        status: next.status,
        ...(current ? { previousStatus: current.status } : {}),
        ...(next.reason ? { reason: next.reason } : {}),
        changedAt: at,
        changedBy: actor.userId,
      }, current?.revision);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const latest = await this.repository.getDay(actor.vendorId, actor.staffId, date);
        if (latest && sameDeclaration(latest, input)) return toDay(actor.staffId, date, latest, now, this.policy);
        throw availabilityError(
          'AVAILABILITY_REVISION_CONFLICT',
          'Availability changed since it was read; reload and retry',
          409,
          'expectedRevision',
          { currentRevision: latest?.revision ?? 0 },
        );
      }
      throw error;
    }
    logger.info({ event: 'staff_availability_declared', vendorId: actor.vendorId, staffId: actor.staffId, date, status: next.status, revision });
    try {
      await this.announce({
        vendorId: actor.vendorId, staffId: actor.staffId, date, status: unavailable ? 'unavailable' : 'available', aggregateVersion: revision, occurredAt: at,
      });
    } catch (error) {
      // The declaration is saved. Consumers read the day again before they act on it.
      logger.error({ event: 'staff_availability_event_failed', vendorId: actor.vendorId, date, error: error instanceof Error ? error.message : String(error) });
    }
    // Only a change of working time changes capacity: undeclared and available plan the same supply.
    if (unavailable !== (current?.status === STAFF_AVAILABILITY_STATUS.UNAVAILABLE)) {
      try {
        await this.refreshCapacity(actor.vendorId);
      } catch (error) {
        // The declaration is saved; the daily horizon extension also applies it.
        logger.error({ event: 'staff_availability_capacity_refresh_failed', vendorId: actor.vendorId, date, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return toDay(actor.staffId, date, next, now, this.policy);
  }

  /** Vendor owner (active, same vendor) or platform admin. Fails closed when Vendor cannot answer. */
  async listForManager(request: LambdaRequest): Promise<VendorStaffAvailabilityView> {
    const vendorId = pathParam(request, 'vendorId');
    const userId = getAuthenticatedUserId(request);
    if (!isAdminCaller(request)) {
      const membership = await this.memberships.resolve(userId);
      if (
        membership.role !== VENDOR_MEMBERSHIP_ROLE.OWNER
        || !membership.active
        || membership.vendorId !== vendorId
      ) {
        throw new ForbiddenError('Not authorized to access this vendor');
      }
    }
    const { fromDate, toDate } = this.range(request);
    return this.vendorView(vendorId, fromDate, toDate);
  }

  /** Caller (Partner BFF via IAM) has already authorized the vendor manager. */
  async vendorView(vendorId: string, fromDate: string, toDate: string): Promise<VendorStaffAvailabilityView> {
    const range = rangeDates(fromDate, toDate, this.policy);
    if ('error' in range) throw new ValidationError(range.error);
    const [records, roster] = await Promise.all([
      this.repository.listVendorRange(vendorId, fromDate, toDate),
      this.roster.listActiveCrewStaff(vendorId).catch((error: unknown) => {
        if (error instanceof VendorRosterUnavailableError) {
          logger.warn({ event: 'staff_availability_roster_unavailable', vendorId });
          return null;
        }
        throw error;
      }),
    ]);
    const now = this.now();
    const rosterById = new Map((roster ?? []).map((member) => [member.staffId, member]));
    const declared = new Map<string, Map<string, StaffAvailabilityRecord>>();
    for (const record of records) {
      if (record.vendorId !== vendorId) continue;
      const day = declared.get(record.date) ?? new Map<string, StaffAvailabilityRecord>();
      day.set(record.staffId, record);
      declared.set(record.date, day);
    }
    return {
      vendorId,
      fromDate,
      toDate,
      rosterAvailable: roster !== null,
      days: range.dates.map((date) => {
        const dayRecords = declared.get(date) ?? new Map<string, StaffAvailabilityRecord>();
        const staffIds = new Set<string>([...(roster ?? []).map((member) => member.staffId), ...dayRecords.keys()]);
        const staff = [...staffIds].sort().map((staffId) => {
          const member: RosterStaff | undefined = rosterById.get(staffId);
          return {
            ...toDay(staffId, date, dayRecords.get(staffId), now, this.policy),
            ...(member?.name ? { name: member.name } : {}),
            crewIds: member?.crewIds ?? [],
            onActiveCrew: Boolean(member),
          };
        });
        const count = (status: string) => staff.filter((entry) => entry.status === status).length;
        return {
          date,
          summary: {
            available: count(STAFF_AVAILABILITY_STATUS.AVAILABLE),
            unavailable: count(STAFF_AVAILABILITY_STATUS.UNAVAILABLE),
            notConfirmed: roster === null ? null : count(STAFF_AVAILABILITY_STATUS.NOT_CONFIRMED),
          },
          staff,
        };
      }),
    };
  }

  private range(request: LambdaRequest): { fromDate: string; toDate: string; dates: string[] } {
    const single = queryValue(request, 'date');
    const fromDate = queryValue(request, 'fromDate') ?? single ?? businessToday(this.now());
    const toDate = queryValue(request, 'toDate') ?? single ?? fromDate;
    const range = rangeDates(fromDate, toDate, this.policy);
    if ('error' in range) throw new ValidationError(range.error);
    return { fromDate, toDate, dates: range.dates };
  }

  private requireDate(value: string, field: string): string {
    if (!isValidDate(value)) throw new ValidationError(`${field} must be a YYYY-MM-DD date`);
    return value;
  }
}

/** Requests new inventory for the vendor's workforce-based pools; other pools do not depend on individual staff. */
export async function refreshWorkforceCapacity(
  vendorId: string,
  repository: CapacityInventoryRepository = getCapacityInventoryRepository(),
  generation: CapacityGenerationService = getCapacityGenerationService(),
): Promise<string[]> {
  const requested: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await repository.listPoolIdsForVendor(vendorId, 100, cursor);
    for (const pool of await repository.batchGetPools(page.items)) {
      if (!pool.workforceBased || pool.inventoryMode === INVENTORY_MODE.LEGACY) continue;
      if (await generation.requestGeneration(pool.capacityPoolId, 'staffAvailabilityChanged')) requested.push(pool.capacityPoolId);
    }
    cursor = page.nextCursor;
  } while (cursor);
  return requested;
}

function sameDeclaration(record: StaffAvailabilityRecord, input: DeclareAvailabilityInput): boolean {
  return record.status === input.status
    && (record.reason ?? undefined) === (input.reason ?? undefined)
    && (record.note ?? undefined) === (input.note || undefined);
}

let service: StaffAvailabilityService | undefined;

export function getStaffAvailabilityService(): StaffAvailabilityService {
  service ??= new StaffAvailabilityService();
  return service;
}
