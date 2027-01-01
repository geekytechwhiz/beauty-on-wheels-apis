import { ConflictError, ForbiddenError, LambdaRequest, NotFoundError, ValidationError } from '@api-hub/utils';

import { getAuthenticatedUserId } from '../auth/access';
import { env } from '../configs/env.config';
import {
  VISIT_HORIZON_DAYS,
  bookableBlock,
  crewKey,
  datedWindow,
  occurrenceDates,
  todayInTimeZone,
  visitIdFor,
  type VisitWindowInput,
} from '../domain/community-visits';
import { HOLD_STATUS } from '../domain/constants';
import { newHoldId } from '../domain/ids';
import { addCivilDays, civilDatesInclusive, hourBucketsEndingAt, isValidDate } from '../domain/time';
import {
  CommunityVisitHoldRecord,
  CommunityVisitScheduleRecord,
  CommunityVisitStore,
  DatedCommunityVisitRecord,
  DynamoCommunityVisitStore,
  VisitReservationRecord,
} from '../repositories/community-visits.repository';
import { getHolidaysRepository, HolidaysRepository } from '../repositories/holidays.repository';
import { getLegacySalesGuard, type LegacySalesGuard } from '../capacity-inventory/services/legacy-sales-guard';
import { parseLimit } from '../utils/request';

export const VISIT_PERMISSION = {
  VIEW: 'visits:view',
  PUBLISH: 'visits:publish',
  MANAGE: 'visits:manage',
} as const;

export interface VisitActor {
  userId: string;
  vendorId: string;
  role: 'owner' | 'staff';
  staffId?: string;
  permissions: string[];
  vendorActive: boolean;
  communityIds: string[];
}

export interface VisitAccessPort {
  resolve(request: LambdaRequest, vendorId: string): Promise<VisitActor>;
}

export interface VisitView extends DatedCommunityVisitRecord {
  bookingIds: string[];
  available: number;
}

/** Customer-facing bookable community visit occurrence. */
export interface BookableVisitOccurrence {
  id: string;
  visitId: string;
  scheduleId: string;
  vendorId: string;
  communityId: string;
  communityName?: string;
  locality?: string;
  city?: string;
  date: string;
  startTime: string;
  endTime: string;
  startAt: string;
  endAt: string;
  timezone: string;
  overnight: boolean;
  capacity: number;
  heldCount: number;
  bookedCount: number;
  available: number;
  status: 'available';
  oneOff: boolean;
}

export interface VisitHoldView {
  id: string;
  holdId: string;
  visitId: string;
  vendorId: string;
  communityId: string;
  status: string;
  expiresAt: string;
  units: number;
  createdAt: string;
  customerId?: string;
  bookingId?: string;
}

const PERMISSION_BY_ROLE = {
  owner: [VISIT_PERMISSION.VIEW, VISIT_PERMISSION.PUBLISH, VISIT_PERMISSION.MANAGE],
  staff: [VISIT_PERMISSION.VIEW],
};

export class CommunityVisitsService {
  constructor(
    private readonly store: CommunityVisitStore,
    private readonly access: VisitAccessPort,
    private readonly now: () => Date = () => new Date(),
    private readonly holidays: HolidaysRepository = getHolidaysRepository(),
    private readonly holdTtlSeconds: number = env.SLOT_HOLD_TTL_SECONDS,
    private readonly legacySales: LegacySalesGuard | null = null,
  ) {}

  async listVisits(request: LambdaRequest, vendorId: string, options: {
    fromDate?: string;
    toDate?: string;
    communityId?: string;
    limit: number;
    cursor?: string;
  }) {
    const actor = await this.access.resolve(request, vendorId);
    this.assert(actor, VISIT_PERMISSION.VIEW);
    if (actor.role === 'owner') {
      const schedules = (await this.store.listSchedules(vendorId)).filter((schedule) => actor.communityIds.includes('*') || actor.communityIds.includes(schedule.communityId));
      for (const schedule of schedules) await this.reconcile(schedule, actor.communityIds, actor.vendorActive);
    }
    const visits = await this.visibleVisits(vendorId, actor);
    const sorted = visits
      .filter((visit) => {
        if (options.communityId && visit.communityId !== options.communityId) return false;
        if (options.fromDate && visit.date < options.fromDate) return false;
        if (options.toDate && visit.date > options.toDate) return false;
        return true;
      })
      .sort((left, right) => `${left.date}${left.startAt}`.localeCompare(`${right.date}${right.startAt}`));
    const start = options.cursor ? sorted.findIndex((visit) => visit.visitId === options.cursor) + 1 : 0;
    if (options.cursor && start <= 0) throw new ValidationError('cursor is invalid');
    const page = sorted.slice(start, start + options.limit);
    const views = await Promise.all(page.map((visit) => this.viewFor(actor, visit)));
    const next = sorted[start + options.limit];
    return { items: views, nextCursor: next?.visitId, nextToken: next?.visitId };
  }

  /**
   * Canonical customer availability: bookable dated community visit occurrences
   * for a community and date range, optionally limited to one vendor.
   */
  async listBookableOccurrences(request: LambdaRequest, input: {
    communityId: string;
    fromDate: string;
    toDate: string;
    vendorId?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: BookableVisitOccurrence[]; nextToken?: string; nextCursor?: string }> {
    getAuthenticatedUserId(request);
    if (!isValidDate(input.fromDate) || !isValidDate(input.toDate)) {
      throw new ValidationError('fromDate and toDate must be YYYY-MM-DD');
    }
    if (input.fromDate > input.toDate) {
      throw new ValidationError('fromDate must be on or before toDate');
    }
    const dates = civilDatesInclusive(input.fromDate, input.toDate);
    if (dates.length > 31) {
      throw new ValidationError('Date range cannot exceed 31 days');
    }
    const visits = await this.store.listVisitsByCommunity(input.communityId, {
      fromDate: input.fromDate,
      toDate: input.toDate,
      vendorId: input.vendorId,
    });
    const holidayCache = new Map<string, Set<string>>();
    const instant = this.now();
    const bookable: BookableVisitOccurrence[] = [];
    for (const visit of visits) {
      if (!holidayCache.has(visit.vendorId)) {
        holidayCache.set(visit.vendorId, await this.vendorHolidayDates(visit.vendorId, dates));
      }
      if (holidayCache.get(visit.vendorId)?.has(visit.date)) continue;
      const block = bookableBlock({
        ...visit,
        units: 1,
        covered: true,
        vendorActive: true,
        now: instant,
      });
      if (block) continue;
      const available = visit.capacity - visit.bookedCount - visit.heldCount;
      if (available <= 0) continue;
      bookable.push(this.toBookable(visit, available));
    }
    bookable.sort((left, right) => `${left.date}${left.startAt}${left.vendorId}`.localeCompare(`${right.date}${right.startAt}${right.vendorId}`));
    const limit = input.limit ?? parseLimit(undefined);
    const start = input.cursor
      ? bookable.findIndex((item) => item.visitId === input.cursor) + 1
      : 0;
    if (input.cursor && start <= 0) throw new ValidationError('cursor is invalid');
    const page = bookable.slice(start, start + limit);
    const next = bookable[start + limit];
    return {
      items: page,
      ...(next ? { nextToken: next.visitId, nextCursor: next.visitId } : {}),
    };
  }

  async createHold(request: LambdaRequest, input: {
    vendorId: string;
    visitId: string;
    units?: number;
    idempotencyKey: string;
  }): Promise<VisitHoldView> {
    const customerId = getAuthenticatedUserId(request);
    const units = input.units ?? 1;
    if (!Number.isInteger(units) || units < 1 || units > 20) {
      throw new ValidationError('units must be an integer between 1 and 20');
    }
    const replay = await this.store.getHoldByIdempotency(customerId, input.idempotencyKey);
    if (replay) return this.toHoldView(replay, true);
    const visit = await this.requireVisit(input.vendorId, input.visitId);
    await this.legacySales?.assertLegacySalesOpen({ vendorId: visit.vendorId, communityId: visit.communityId });
    // Revalidate against the authoritative occurrence (GSI browse is eventually consistent).
    const holidays = await this.vendorHolidayDates(visit.vendorId, [visit.date]);
    if (holidays.has(visit.date)) {
      throw new ConflictError('Visit is not bookable: holiday');
    }
    const block = bookableBlock({
      ...visit,
      units,
      covered: true,
      vendorActive: true,
      now: this.now(),
    });
    if (block) throw new ConflictError(`Visit is not bookable: ${block}`);
    const instant = this.now();
    const hold: CommunityVisitHoldRecord = {
      holdId: newHoldId(),
      visitId: visit.visitId,
      vendorId: visit.vendorId,
      communityId: visit.communityId,
      customerId,
      units,
      status: HOLD_STATUS.ACTIVE,
      createdAt: instant.toISOString(),
      updatedAt: instant.toISOString(),
      expiresAt: new Date(instant.getTime() + this.holdTtlSeconds * 1000).toISOString(),
    };
    const created = await this.store.createHold({ visit, hold, idempotencyKey: input.idempotencyKey });
    return this.toHoldView(created, true);
  }

  async findHold(holdId: string): Promise<CommunityVisitHoldRecord | null> {
    return this.store.getHold(holdId);
  }

  async releaseHold(request: LambdaRequest, holdId: string): Promise<VisitHoldView> {
    const hold = await this.store.getHold(holdId);
    if (!hold) throw new NotFoundError('Hold not found');
    const userId = getAuthenticatedUserId(request);
    if (userId !== hold.customerId) throw new ForbiddenError('Not authorized to release this hold');
    if (hold.status !== HOLD_STATUS.ACTIVE) return this.toHoldView(hold, true);
    const visit = await this.requireVisit(hold.vendorId, hold.visitId);
    return this.toHoldView(await this.store.releaseHold({ visit, hold, nextStatus: 'released' }), true);
  }

  async confirmHold(input: { holdId: string; bookingId: string }): Promise<{
    hold: VisitHoldView;
    visit: VisitView;
  }> {
    const hold = await this.store.getHold(input.holdId);
    if (!hold) throw new NotFoundError('Hold not found');
    if (hold.status === HOLD_STATUS.CONSUMED && hold.bookingId === input.bookingId) {
      const visit = await this.requireVisit(hold.vendorId, hold.visitId);
      return {
        hold: this.toHoldView(hold, true),
        visit: { ...visit, bookingIds: [input.bookingId], available: visit.capacity - visit.bookedCount - visit.heldCount },
      };
    }
    if (hold.status !== HOLD_STATUS.ACTIVE) throw new ConflictError('Hold is not active');
    if (hold.expiresAt <= this.now().toISOString()) {
      const visit = await this.requireVisit(hold.vendorId, hold.visitId);
      await this.store.releaseHold({ visit, hold, nextStatus: 'expired' });
      throw new ConflictError('Hold has expired');
    }
    const visit = await this.requireVisit(hold.vendorId, hold.visitId);
    const confirmed = await this.store.confirmHold({ visit, hold, bookingId: input.bookingId });
    return {
      hold: this.toHoldView(confirmed.hold, true),
      visit: {
        ...confirmed.visit,
        bookingIds: [input.bookingId],
        available: confirmed.visit.capacity - confirmed.visit.bookedCount - confirmed.visit.heldCount,
      },
    };
  }

  async expireDueHolds(instant = this.now()): Promise<{ expired: number; failed: number }> {
    const buckets = hourBucketsEndingAt(instant, env.EXPIRY_LOOKBACK_HOURS);
    const seen = new Set<string>();
    let expired = 0;
    let failed = 0;
    const nowIso = instant.toISOString();
    for (const bucket of buckets) {
      const candidates = await this.store.listExpiredHolds(nowIso, bucket);
      for (const hold of candidates) {
        if (seen.has(hold.holdId) || hold.status !== HOLD_STATUS.ACTIVE) continue;
        seen.add(hold.holdId);
        try {
          const visit = await this.store.getVisit(hold.vendorId, hold.visitId);
          if (!visit) continue;
          await this.store.releaseHold({ visit, hold, nextStatus: 'expired' });
          expired += 1;
        } catch {
          failed += 1;
        }
      }
    }
    return { expired, failed };
  }

  private async reconcile(schedule: CommunityVisitScheduleRecord, communityIds: string[], vendorActive: boolean) {
    const today = todayInTimeZone(schedule.timezone, this.now());
    const horizon = addCivilDays(today, VISIT_HORIZON_DAYS);
    const through = schedule.oneOff && schedule.effectiveDate > horizon ? schedule.effectiveDate : horizon;
    const wanted = new Set(
      schedule.active !== false && vendorActive && communityIds.includes(schedule.communityId)
        ? occurrenceDates(this.toWindow(schedule), today, through)
        : [],
    );
    const existing = (await this.store.listVisits(schedule.vendorId)).filter((visit) => visit.scheduleId === schedule.scheduleId);
    const preserved: Array<{ visitId: string; date: string; bookedCount: number; heldCount: number }> = [];
    for (const visit of existing) {
      if (visit.date < today) continue;
      const reserved = visit.bookedCount + visit.heldCount > 0;
      const keep = reserved || visit.exception || visit.status === 'cancelled';
      if (!wanted.has(visit.date)) {
        if (keep) {
          if (reserved) preserved.push({ visitId: visit.visitId, date: visit.date, bookedCount: visit.bookedCount, heldCount: visit.heldCount });
          continue;
        }
        await this.store.replaceVisit({ ...visit, status: 'cancelled', exception: true, version: visit.version + 1, updatedAt: this.now().toISOString() }, visit.version);
        continue;
      }
      if (keep) {
        if (reserved && this.windowChanged(visit, schedule)) {
          preserved.push({ visitId: visit.visitId, date: visit.date, bookedCount: visit.bookedCount, heldCount: visit.heldCount });
        }
        continue;
      }
      const refreshed = this.buildVisit(schedule, visit.date, visit.createdAt);
      if (this.windowChanged(visit, schedule) || visit.capacity !== schedule.capacity || visit.bookingCutoffMinutes !== schedule.bookingCutoffMinutes) {
        await this.store.replaceVisit({ ...refreshed, version: visit.version + 1 }, visit.version);
      }
    }
    for (const date of wanted) {
      const visitId = visitIdFor(schedule.scheduleId, date);
      if (existing.some((visit) => visit.visitId === visitId)) continue;
      await this.store.saveVisit(this.buildVisit(schedule, date, this.now().toISOString()));
    }
    return preserved;
  }

  private buildVisit(schedule: CommunityVisitScheduleRecord, date: string, createdAt: string): DatedCommunityVisitRecord {
    const window = datedWindow(date, schedule.startTime, schedule.endTime, schedule.timezone);
    return {
      visitId: visitIdFor(schedule.scheduleId, date),
      scheduleId: schedule.scheduleId,
      vendorId: schedule.vendorId,
      communityId: schedule.communityId,
      communityName: schedule.communityName,
      locality: schedule.locality,
      city: schedule.city,
      timezone: schedule.timezone,
      date,
      startTime: schedule.startTime,
      endTime: schedule.endTime,
      startAt: window.startAt,
      endAt: window.endAt,
      overnight: window.overnight,
      capacity: schedule.capacity,
      bookedCount: 0,
      heldCount: 0,
      status: 'scheduled',
      oneOff: schedule.oneOff,
      exception: false,
      bookingCutoffMinutes: schedule.bookingCutoffMinutes,
      crewId: schedule.crewId,
      version: 1,
      assignedStaffIds: [],
      createdAt,
      updatedAt: createdAt,
    };
  }

  private async visibleVisits(vendorId: string, actor: VisitActor) {
    const visits = await this.store.listVisits(vendorId);
    if (actor.role === 'owner') return visits.filter((visit) => actor.communityIds.includes('*') || actor.communityIds.includes(visit.communityId) || visit.bookedCount + visit.heldCount > 0);
    return (await Promise.all(visits.map(async (visit) => {
      if (visit.assignedStaffIds.includes(actor.staffId ?? '')) return visit;
      const reservations = await this.store.listReservations(vendorId, visit.visitId);
      return reservations.some((item) => item.status === 'booked' && item.staffId && item.staffId === actor.staffId) ? visit : null;
    }))).filter((visit): visit is DatedCommunityVisitRecord => Boolean(visit));
  }

  private async reservationsFor(actor: VisitActor, visitId: string, vendorId: string) {
    const reservations = await this.store.listReservations(vendorId, visitId);
    if (actor.role === 'owner') return reservations;
    return reservations.filter((item) => item.staffId && item.staffId === actor.staffId);
  }

  private async viewFor(actor: VisitActor, visit: DatedCommunityVisitRecord): Promise<VisitView> {
    const reservations = await this.reservationsFor(actor, visit.visitId, visit.vendorId);
    return {
      ...visit,
      bookingIds: reservations.filter((item) => item.status === 'booked').map((item) => item.bookingId),
      available: Math.max(0, visit.capacity - visit.bookedCount - visit.heldCount),
    };
  }

  private async requireVisit(vendorId: string, visitId: string) {
    const visit = await this.store.getVisit(vendorId, visitId);
    if (!visit || visit.vendorId !== vendorId) throw new NotFoundError('Visit not found');
    return visit;
  }

  private assert(actor: VisitActor, permission: string) {
    if (!actor.vendorActive) {
      throw new ForbiddenError('Vendor is not active');
    }
    if (!actor.permissions.includes(permission)) {
      throw new ForbiddenError(`Missing permission: ${permission}`);
    }
  }

  private toWindow(input: Pick<CommunityVisitScheduleRecord, 'days' | 'startTime' | 'endTime' | 'effectiveDate' | 'timezone' | 'oneOff' | 'crewId'>): VisitWindowInput {
    return { ...input, crewId: crewKey(input.crewId) === 'shared' ? undefined : input.crewId };
  }

  private windowChanged(visit: DatedCommunityVisitRecord, schedule: CommunityVisitScheduleRecord) {
    return visit.startTime !== schedule.startTime || visit.endTime !== schedule.endTime || visit.timezone !== schedule.timezone;
  }

  private toBookable(visit: DatedCommunityVisitRecord, available: number): BookableVisitOccurrence {
    return {
      id: visit.visitId,
      visitId: visit.visitId,
      scheduleId: visit.scheduleId,
      vendorId: visit.vendorId,
      communityId: visit.communityId,
      communityName: visit.communityName,
      locality: visit.locality,
      city: visit.city,
      date: visit.date,
      startTime: visit.startTime,
      endTime: visit.endTime,
      startAt: visit.startAt,
      endAt: visit.endAt,
      timezone: visit.timezone,
      overnight: visit.overnight,
      capacity: visit.capacity,
      heldCount: visit.heldCount,
      bookedCount: visit.bookedCount,
      available,
      status: 'available',
      oneOff: visit.oneOff,
    };
  }

  private toHoldView(hold: CommunityVisitHoldRecord, includeCustomer: boolean): VisitHoldView {
    return {
      id: hold.holdId,
      holdId: hold.holdId,
      visitId: hold.visitId,
      vendorId: hold.vendorId,
      communityId: hold.communityId,
      status: hold.status,
      expiresAt: hold.expiresAt,
      units: hold.units,
      createdAt: hold.createdAt,
      ...(includeCustomer ? { customerId: hold.customerId } : {}),
      ...(hold.bookingId ? { bookingId: hold.bookingId } : {}),
    };
  }

  private async vendorHolidayDates(vendorId: string, dates: string[]): Promise<Set<string>> {
    const holidays = await this.holidays.listVendorHolidays(vendorId);
    const wanted = new Set(dates);
    const closed = new Set<string>();
    for (const holiday of holidays) {
      if (wanted.has(holiday.date)) closed.add(holiday.date);
    }
    return closed;
  }
}

export class HttpVisitAccess implements VisitAccessPort {
  async resolve(request: LambdaRequest, vendorId: string): Promise<VisitActor> {
    return {
      userId: getAuthenticatedUserId(request),
      vendorId,
      role: 'owner',
      permissions: PERMISSION_BY_ROLE.owner,
      vendorActive: true,
      communityIds: ['*'],
    };
  }
}

export function communityIdsFrom(value: unknown): string[] {
  const root = value && typeof value === 'object' ? value as { data?: unknown; items?: unknown } : undefined;
  const data = root?.data && typeof root.data === 'object' ? root.data as { items?: unknown } : undefined;
  const items = Array.isArray(value) ? value : Array.isArray(root?.items) ? root.items : Array.isArray(root?.data) ? root.data : Array.isArray(data?.items) ? data.items : [];
  return items.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as { id?: unknown; communityId?: unknown };
    const id = typeof record.communityId === 'string' ? record.communityId : typeof record.id === 'string' ? record.id : '';
    return id ? [id] : [];
  });
}

let service: CommunityVisitsService;
export function getCommunityVisitsService() {
  if (!service) {
    service = new CommunityVisitsService(
      new DynamoCommunityVisitStore(),
      new HttpVisitAccess(),
      () => new Date(),
      getHolidaysRepository(),
      env.SLOT_HOLD_TTL_SECONDS,
      getLegacySalesGuard(),
    );
  }
  return service;
}

export type { VisitReservationRecord };
