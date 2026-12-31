import { createHash } from 'crypto';

import { createChildLogger, createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError, LambdaRequest, ValidationError } from '@api-hub/utils';

import { actorDetails } from '../auth/vendor-operations';
import { env } from '../configs/env.config';
import {
  assertCrewAssignable,
  assignmentEventFor,
  buildAssignmentHistoryEntry,
  type SchedulingCrew,
} from '../domain/crew-assignment';
import { appendScheduleHistory } from '../domain/package-visit';
import { visitLifecycleOutbox } from '../domain/visit-events';
import { assertVisitDeliverable, isV2Visit } from '../domain/v2-visit-rules';
import { OPERATIONS_TIMEZONE, addCalendarDays, calendarDateInTimeZone } from '../domain/vendor-package-visits';
import { BookingError } from '../errors';
import { requireIdempotencyKey } from '../http/idempotency';
import {
  CapacityReservationRejectedError,
  getCapacityReservationGateway,
  type CapacityReservationGateway,
} from '../integrations/capacity-reservation.client';
import { SchedulingCrewGateway, getSchedulingCrewGateway } from '../integrations/scheduling-crews.client';
import { OperationalAccessGateway, getOperationalAccessGateway } from '../integrations/vendor.client';
import { CustomerPlansRepository, getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import { VisitTransfersRepository, getVisitTransfersRepository } from '../repositories/visit-transfers.repository';
import {
  PACKAGE_VISIT_STATUS,
  VISIT_ASSIGNMENT_STATUS,
  type PackageVisitAssignmentHistoryRecord,
  type PackageVisitRecord,
} from '../types/package-visit.types';
import {
  TERMINAL_VISIT_TRANSFER_STATUSES,
  VISIT_TRANSFER_KIND,
  VISIT_TRANSFER_STATUS,
  type VisitTransferKind,
  type VisitTransferOperation,
} from '../types/visit-transfer.types';
import { CHECKOUT_METRIC, recordCheckoutMetric } from './checkout-metrics';

const baseLogger = createLogger({ service: 'visit-transfers', redactPII: true });

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_\-#:.]{1,128}$/;
/** First retry delay; doubles per attempt. */
const RETRY_BASE_MS = 30_000;
const HISTORY_MAX_PAGE = 50;

export interface VisitTransferPolicy {
  maxShiftDays: number;
  maxAttempts: number;
}

export interface VisitTransferView {
  operationId: string;
  visitId: string;
  kind: VisitTransferKind;
  status: VisitTransferOperation['status'];
  targetCrewId: string;
  targetDate: string;
  assignedCrewId?: string;
  source: VisitTransferOperation['source'];
  failureCode?: string;
  failureMessage?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface EligibleCrew {
  crewId: string;
  name?: string;
  vanLabel?: string;
  eligible: boolean;
  reasonCode?: 'crewInactive' | 'crewTooSmall' | 'noCapacity' | 'currentCrew';
  freeMinutes?: number;
}

function policyFromEnv(): VisitTransferPolicy {
  const int = (raw: string | undefined, fallback: number, min: number, max: number) => {
    const parsed = Number(raw);
    return Number.isInteger(parsed) ? Math.min(Math.max(parsed, min), max) : fallback;
  };
  return {
    maxShiftDays: int(env.VISIT_RESCHEDULE_MAX_SHIFT_DAYS, 7, 1, 31),
    maxAttempts: int(env.VISIT_TRANSFER_MAX_ATTEMPTS, 6, 1, 20),
  };
}

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function terminal(operation: VisitTransferOperation): boolean {
  return TERMINAL_VISIT_TRANSFER_STATUSES.includes(operation.status);
}

/**
 * Allocation-aware reassignment and rescheduling for V2 package visits.
 *
 * The visit is fenced (pendingTransfer) before Availability is called, so no
 * start, completion, assignment or other transfer can interleave. Availability
 * moves the sold allocation atomically and idempotently on the operation id, so
 * the original capacity is never released before the replacement is held. Only
 * after Availability confirms does the visit take its new crew/date and lose the
 * fence. Retryable failures stay fenced and are resumed by the recovery worker;
 * a definitive refusal unfences the visit unchanged.
 */
export class VisitTransferService {
  private readonly logger = createChildLogger(baseLogger, { service: 'VisitTransferService' });

  constructor(
    private readonly plans: CustomerPlansRepository = getCustomerPlansRepository(),
    private readonly transfers: VisitTransfersRepository = getVisitTransfersRepository(),
    private readonly capacity: () => CapacityReservationGateway = getCapacityReservationGateway,
    private readonly vendors: OperationalAccessGateway = getOperationalAccessGateway(),
    private readonly crews: SchedulingCrewGateway = getSchedulingCrewGateway(),
    private readonly now: () => Date = () => new Date(),
    private readonly policy: VisitTransferPolicy = policyFromEnv(),
  ) {}

  reassign(request: LambdaRequest): Promise<VisitTransferView> {
    return this.start(request, VISIT_TRANSFER_KIND.REASSIGN);
  }

  reschedule(request: LambdaRequest): Promise<VisitTransferView> {
    return this.start(request, VISIT_TRANSFER_KIND.RESCHEDULE);
  }

  async getOperation(request: LambdaRequest): Promise<VisitTransferView> {
    const vendorId = pathParam(request, 'vendorId');
    await actorDetails(request, vendorId, this.vendors);
    const operationId = pathParam(request, 'operationId');
    const operation = await this.transfers.getOperation(operationId);
    if (!operation || operation.vendorId !== vendorId || operation.visitId !== pathParam(request, 'visitId')) {
      throw new BookingError('TRANSFER_NOT_FOUND', 'Transfer not found', 404, 'operationId', false);
    }
    return view(operation);
  }

  async history(request: LambdaRequest): Promise<{ visitId: string; items: PackageVisitAssignmentHistoryRecord[]; nextToken: string | null }> {
    const vendorId = pathParam(request, 'vendorId');
    await actorDetails(request, vendorId, this.vendors);
    const visit = await this.vendorVisit(vendorId, pathParam(request, 'visitId'));
    const query = queryOf(request);
    const limitRaw = query.limit ?? '20';
    const limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_MAX_PAGE) {
      throw new ValidationError(`limit must be an integer from 1 to ${HISTORY_MAX_PAGE}`);
    }
    const after = decodeHistoryToken(query.nextToken, visit.visitId);
    const all = (await this.plans.listAssignmentHistory(visit.visitId))
      .filter((item) => item.vendorId === vendorId)
      .sort((left, right) => left.at.localeCompare(right.at) || left.eventId.localeCompare(right.eventId));
    const start = after ? all.findIndex((item) => item.at > after.at || (item.at === after.at && item.eventId > after.eventId)) : 0;
    const from = start < 0 ? all.length : start;
    const items = all.slice(from, from + limit);
    const last = items[items.length - 1];
    return {
      visitId: visit.visitId,
      items,
      nextToken: last && from + items.length < all.length ? encodeHistoryToken(visit.visitId, last) : null,
    };
  }

  async eligibleCrews(request: LambdaRequest): Promise<{
    visitId: string;
    date: string;
    crewMinutes: number;
    capacityChecked: boolean;
    assignedCrewId?: string;
    allocatedCrewId?: string;
    crews: EligibleCrew[];
  }> {
    const vendorId = pathParam(request, 'vendorId');
    await actorDetails(request, vendorId, this.vendors);
    const visit = await this.vendorVisit(vendorId, pathParam(request, 'visitId'));
    const currentDate = visitDate(visit);
    const query = queryOf(request);
    const date = query.date ? this.allowedTargetDate(query.date, currentDate) : currentDate;
    const roster = await this.crews.listCrews(vendorId);
    let free: Map<string, number> | undefined;
    if (isV2Visit(visit)) {
      assertVisitDeliverable(visit);
      const reference = allocationOf(visit);
      const targets = await this.capacity().listTransferTargets({ ...reference, ...(date !== currentDate ? { targetDate: date } : {}) });
      free = new Map();
      for (const target of targets.targets) free.set(target.crewId, Math.max(free.get(target.crewId) ?? 0, target.freeMinutes));
    }
    const crews = roster
      .filter((crew) => crew.vendorId === vendorId)
      .map((crew): EligibleCrew => {
        const identity = { crewId: crew.crewId, ...(crew.name ? { name: crew.name } : {}), ...(crew.vanLabel ? { vanLabel: crew.vanLabel } : {}) };
        const blocker = crewBlocker(crew);
        if (blocker) return { ...identity, eligible: false, reasonCode: blocker };
        const onCurrent = crew.crewId === (visit.allocatedCrewId ?? visit.crewAssignment?.crewId) && date === currentDate;
        if (onCurrent) return { ...identity, eligible: false, reasonCode: 'currentCrew' };
        if (!free) return { ...identity, eligible: true };
        const minutes = free.get(crew.crewId);
        return minutes === undefined
          ? { ...identity, eligible: false, reasonCode: 'noCapacity' }
          : { ...identity, eligible: true, freeMinutes: minutes };
      });
    return {
      visitId: visit.visitId,
      date,
      crewMinutes: visit.durationMinutes,
      capacityChecked: Boolean(free),
      ...(visit.crewAssignment?.crewId ? { assignedCrewId: visit.crewAssignment.crewId } : {}),
      ...(visit.allocatedCrewId ? { allocatedCrewId: visit.allocatedCrewId } : {}),
      crews,
    };
  }

  /** Scheduled: resumes operations whose next attempt is due. */
  async recoverDue(limit = 25): Promise<{ processed: number; failed: number }> {
    const ids = await this.transfers.listDue(this.now().toISOString(), limit);
    let failed = 0;
    for (const id of ids) {
      try {
        const operation = await this.transfers.getOperation(id);
        if (operation && !terminal(operation)) await this.advance(operation);
      } catch (error) {
        failed += 1;
        this.logger.error({ event: 'visit_transfer_recovery_failed', operationId: id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { processed: ids.length, failed };
  }

  private async start(request: LambdaRequest, kind: VisitTransferKind): Promise<VisitTransferView> {
    const vendorId = pathParam(request, 'vendorId');
    const actor = await actorDetails(request, vendorId, this.vendors);
    const idempotencyKey = requireIdempotencyKey(request);
    const visitId = pathParam(request, 'visitId');
    const body = parseBody(request.body, kind);
    const operationId = `vt_${sha(`${vendorId}|${visitId}|${idempotencyKey}`).slice(0, 32)}`;
    const requestHash = sha(JSON.stringify({ kind, visitId, ...body }));

    const existing = await this.transfers.getOperation(operationId);
    if (existing) return this.resume(existing, requestHash);

    const visit = await this.vendorVisit(vendorId, visitId);
    if (!isV2Visit(visit)) {
      throw new BookingError(
        'ALLOCATION_TRANSFER_NOT_REQUIRED',
        kind === VISIT_TRANSFER_KIND.REASSIGN
          ? 'Legacy visits have no crew allocation'
          : 'Legacy visits have no crew allocation; reschedule with the plan visit schedule route',
        409,
        'visitId',
        false,
      );
    }
    assertVisitDeliverable(visit);
    if (visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED) {
      throw new BookingError('VISIT_NOT_SCHEDULED', `A ${visit.status} visit cannot be moved`, 409, 'visitId', false);
    }
    if (visit.pendingTransfer) {
      throw new BookingError('TRANSFER_IN_PROGRESS', 'Another transfer is in progress for this visit', 409, 'visitId', true);
    }
    const reference = allocationOf(visit);
    const currentDate = visitDate(visit);
    const targetDate = kind === VISIT_TRANSFER_KIND.RESCHEDULE ? this.allowedTargetDate(body.date!, currentDate) : currentDate;
    const assignedCrewId = visit.crewAssignment?.crewId;
    const targetCrewId = body.crewId ?? visit.allocatedCrewId ?? assignedCrewId;
    if (!targetCrewId) throw new ValidationError('crewId is required');

    const crew = (await this.crews.listCrews(vendorId)).find((item) => item.crewId === targetCrewId && item.vendorId === vendorId);
    if (!crew) throw new BookingError('CREW_NOT_FOUND', 'Crew not found for this vendor', 404, 'crewId', false);
    const staffIds = assertCrewAssignable(crew);

    if (targetCrewId === visit.allocatedCrewId && targetDate === currentDate) {
      throw new BookingError(
        'ALLOCATION_TRANSFER_NOT_REQUIRED',
        assignedCrewId === targetCrewId
          ? 'The visit is already on this crew and date'
          : 'Capacity is already on this crew',
        409,
        'crewId',
        false,
      );
    }
    // Reassign always assigns the target crew. Reschedule keeps an existing assignment, on the target crew.
    const assignCrewId = kind === VISIT_TRANSFER_KIND.REASSIGN || assignedCrewId || body.crewId ? targetCrewId : undefined;

    const now = this.now().toISOString();
    const operation: VisitTransferOperation = {
      operationId,
      vendorId,
      visitId,
      planId: visit.planId,
      kind,
      requestHash,
      actorId: actor.userId,
      ...reference,
      targetCrewId,
      targetDate,
      ...(assignCrewId ? { assignCrewId, assignStaffIds: staffIds } : {}),
      source: {
        ...(visit.allocatedCrewId ? { allocatedCrewId: visit.allocatedCrewId } : {}),
        ...(assignedCrewId ? { assignedCrewId } : {}),
        date: currentDate,
      },
      status: VISIT_TRANSFER_STATUS.FENCED,
      attempts: 0,
      nextAttemptAt: new Date(this.now().getTime() + RETRY_BASE_MS).toISOString(),
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    const fenced: PackageVisitRecord = {
      ...visit,
      pendingTransfer: { operationId, startedAt: now },
      updatedAt: now,
      version: visit.version + 1,
    };
    try {
      await this.transfers.createFenced(operation, fenced, visit.version);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const raced = await this.transfers.getOperation(operationId);
        if (raced) return this.resume(raced, requestHash);
        throw new BookingError('VISIT_CHANGED', 'The visit changed while the transfer was starting. Reload and retry', 409, 'visitId', true);
      }
      throw error;
    }
    recordCheckoutMetric(CHECKOUT_METRIC.ALLOCATION_TRANSFER_REQUESTED);
    this.logger.info({ event: 'visit_transfer_requested', operationId, vendorId, visitId, kind });
    return view(await this.advance(operation));
  }

  private async resume(existing: VisitTransferOperation, requestHash: string): Promise<VisitTransferView> {
    if (existing.requestHash !== requestHash) {
      throw new BookingError('IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was reused with a different request', 409, undefined, false);
    }
    if (terminal(existing) || existing.status === VISIT_TRANSFER_STATUS.RECONCILIATION_REQUIRED) return view(existing);
    return view(await this.advance(existing));
  }

  /** Drives one operation forward. Safe to call concurrently: every write is version-conditional. */
  private async advance(operation: VisitTransferOperation): Promise<VisitTransferOperation> {
    if (operation.status === VISIT_TRANSFER_STATUS.REPLACEMENT_CONFIRMED) return this.applyToVisit(operation);
    if (operation.status !== VISIT_TRANSFER_STATUS.FENCED) return operation;
    const now = this.now();
    let moved;
    try {
      moved = await this.capacity().transferAllocation({
        reservationId: operation.reservationId,
        ordinal: operation.ordinal,
        transferId: operation.operationId,
        targetCrewId: operation.targetCrewId,
        ...(operation.targetDate !== operation.source.date ? { targetDate: operation.targetDate } : {}),
        reason: `${operation.kind} by vendor ${operation.vendorId}`,
      });
    } catch (error) {
      if (error instanceof CapacityReservationRejectedError && !error.retryable) return this.fail(operation, error);
      return this.retryLater(operation, error);
    }
    const confirmed: VisitTransferOperation = {
      ...operation,
      status: VISIT_TRANSFER_STATUS.REPLACEMENT_CONFIRMED,
      attempts: operation.attempts + 1,
      fromBucket: moved.fromBucket,
      toBucket: moved.toBucket,
      nextAttemptAt: new Date(now.getTime() + RETRY_BASE_MS).toISOString(),
      updatedAt: now.toISOString(),
      version: operation.version + 1,
    };
    try {
      await this.transfers.save(confirmed, operation.version);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return this.reread(operation);
      throw error;
    }
    return this.applyToVisit(confirmed);
  }

  /** Writes the new crew/date onto the visit and releases the fence, in one transaction with the operation. */
  private async applyToVisit(operation: VisitTransferOperation): Promise<VisitTransferOperation> {
    const visit = await this.plans.getVisitByKey(operation.planId, operation.ordinal, operation.visitId);
    const now = this.now().toISOString();
    if (!visit || visit.pendingTransfer?.operationId !== operation.operationId || !operation.toBucket) {
      return this.reconcile(operation, 'VISIT_FENCE_LOST', 'The visit no longer carries this transfer fence');
    }
    const next = applyTransfer(visit, operation, now);
    const extra = [this.transfers.fencedVisitPut(next, visit.version, operation.operationId)];
    const event = assignmentEventFor(visit, next.crewAssignment?.crewId ?? null);
    if (next.crewAssignment?.crewId !== visit.crewAssignment?.crewId) {
      extra.push(this.transfers.historyPut(buildAssignmentHistoryEntry({
        visit,
        next,
        eventId: `TRANSFER#${operation.operationId}`,
        event,
        actorId: operation.actorId,
        now,
      })));
    }
    extra.push(...visitLifecycleOutbox(visit, next, { crewCause: 'transfer', changeGroupId: operation.operationId })
      .map((item) => this.transfers.outboxPut(item)));
    const completed: VisitTransferOperation = {
      ...operation,
      status: VISIT_TRANSFER_STATUS.COMPLETED,
      completedAt: now,
      updatedAt: now,
      version: operation.version + 1,
    };
    delete completed.nextAttemptAt;
    try {
      await this.transfers.save(completed, operation.version, extra);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return this.reread(operation);
      throw error;
    }
    recordCheckoutMetric(CHECKOUT_METRIC.ALLOCATION_TRANSFER_COMPLETED);
    this.logger.info({ event: 'visit_transfer_completed', operationId: operation.operationId, visitId: operation.visitId, kind: operation.kind });
    return completed;
  }

  /** Availability refused and moved nothing: unfence the visit unchanged and record why. */
  private async fail(operation: VisitTransferOperation, error: CapacityReservationRejectedError): Promise<never> {
    const visit = await this.plans.getVisitByKey(operation.planId, operation.ordinal, operation.visitId);
    const now = this.now().toISOString();
    const failed: VisitTransferOperation = {
      ...operation,
      status: VISIT_TRANSFER_STATUS.FAILED,
      attempts: operation.attempts + 1,
      failureCode: error.rejection.code,
      failureMessage: error.rejection.message.slice(0, 300),
      completedAt: now,
      updatedAt: now,
      version: operation.version + 1,
    };
    delete failed.nextAttemptAt;
    const extra = [];
    if (visit && visit.pendingTransfer?.operationId === operation.operationId) {
      const unfenced: PackageVisitRecord = { ...visit, updatedAt: now, version: visit.version + 1 };
      delete unfenced.pendingTransfer;
      extra.push(this.transfers.fencedVisitPut(unfenced, visit.version, operation.operationId));
    }
    try {
      await this.transfers.save(failed, operation.version, extra);
    } catch (conflict) {
      if (!(conflict instanceof ConditionalWriteConflictError)) throw conflict;
    }
    recordCheckoutMetric(CHECKOUT_METRIC.ALLOCATION_TRANSFER_FAILED);
    this.logger.warn({ event: 'visit_transfer_rejected', operationId: operation.operationId, code: error.rejection.code });
    throw new BookingError(error.rejection.code, error.rejection.message, error.statusCode, 'crewId', false);
  }

  private async retryLater(operation: VisitTransferOperation, error: unknown): Promise<VisitTransferOperation> {
    const attempts = operation.attempts + 1;
    const now = this.now();
    this.logger.warn({ event: 'visit_transfer_retry_scheduled', operationId: operation.operationId, attempts, error: error instanceof Error ? error.message : String(error) });
    if (attempts >= this.policy.maxAttempts) {
      return this.reconcile({ ...operation, attempts }, 'CAPACITY_OUTCOME_UNKNOWN', 'Availability did not confirm the transfer after the maximum attempts');
    }
    const next: VisitTransferOperation = {
      ...operation,
      attempts,
      nextAttemptAt: new Date(now.getTime() + RETRY_BASE_MS * 2 ** (attempts - 1)).toISOString(),
      updatedAt: now.toISOString(),
      version: operation.version + 1,
    };
    try {
      return await this.transfers.save(next, operation.version);
    } catch (conflict) {
      if (conflict instanceof ConditionalWriteConflictError) return this.reread(operation);
      throw conflict;
    }
  }

  /** Stops automatic retries. The visit stays fenced so nothing executes on uncertain capacity. */
  private async reconcile(operation: VisitTransferOperation, code: string, message: string): Promise<VisitTransferOperation> {
    const now = this.now().toISOString();
    const next: VisitTransferOperation = {
      ...operation,
      status: VISIT_TRANSFER_STATUS.RECONCILIATION_REQUIRED,
      failureCode: code,
      failureMessage: message,
      updatedAt: now,
      version: operation.version + 1,
    };
    delete next.nextAttemptAt;
    try {
      await this.transfers.save(next, operation.version);
    } catch (conflict) {
      if (conflict instanceof ConditionalWriteConflictError) return this.reread(operation);
      throw conflict;
    }
    recordCheckoutMetric(CHECKOUT_METRIC.ALLOCATION_TRANSFER_RECONCILIATION_REQUIRED);
    this.logger.error({ event: 'visit_transfer_reconciliation_required', operationId: operation.operationId, visitId: operation.visitId, code });
    return next;
  }

  private async reread(operation: VisitTransferOperation): Promise<VisitTransferOperation> {
    return (await this.transfers.getOperation(operation.operationId)) ?? operation;
  }

  private async vendorVisit(vendorId: string, visitId: string): Promise<PackageVisitRecord> {
    const visit = visitId ? await this.plans.getVisitById(visitId) : null;
    // Another vendor's visit is indistinguishable from a missing one.
    if (!visit || visit.vendorId !== vendorId) throw new BookingError('VISIT_NOT_FOUND', 'Visit not found', 404, 'visitId', false);
    return visit;
  }

  private allowedTargetDate(raw: string, currentDate: string): string {
    const date = raw.trim();
    if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new ValidationError('date must be YYYY-MM-DD');
    const today = calendarDateInTimeZone(this.now(), OPERATIONS_TIMEZONE);
    if (date < today) throw new BookingError('RESCHEDULE_DATE_NOT_ALLOWED', 'A visit cannot be moved into the past', 409, 'date', false);
    const lower = addCalendarDays(currentDate, -this.policy.maxShiftDays);
    const upper = addCalendarDays(currentDate, this.policy.maxShiftDays);
    if (date < lower || date > upper) {
      throw new BookingError(
        'RESCHEDULE_DATE_NOT_ALLOWED',
        `A visit can move at most ${this.policy.maxShiftDays} days from its current date`,
        409,
        'date',
        false,
      );
    }
    return date;
  }
}

function applyTransfer(visit: PackageVisitRecord, operation: VisitTransferOperation, now: string): PackageVisitRecord {
  const to = operation.toBucket!;
  const next: PackageVisitRecord = { ...visit, allocatedCrewId: to.crewId, updatedAt: now, version: visit.version + 1 };
  delete next.pendingTransfer;
  const currentDate = visitDate(visit);
  // Places belong to the old crew and day; the visit goes back to the target crew's queue.
  if (to.date !== currentDate || (operation.assignCrewId && visit.crewAssignment?.crewId !== operation.assignCrewId)) delete next.claims;
  if (to.date !== currentDate) {
    next.serviceDate = to.date;
    next.scheduleStartDate = to.date;
    next.scheduleEndDate = to.date;
    next.scheduleHistory = appendScheduleHistory(visit, {
      at: now,
      action: 'rescheduled',
      by: operation.actorId,
      from: {
        scheduleStartDate: visit.scheduleStartDate ?? currentDate,
        scheduleEndDate: visit.scheduleEndDate ?? currentDate,
        ...(visit.crewAssignment?.crewId ? { crewId: visit.crewAssignment.crewId } : {}),
      },
      to: {
        scheduleStartDate: to.date,
        scheduleEndDate: to.date,
        ...(operation.assignCrewId ? { crewId: operation.assignCrewId } : {}),
      },
      reason: `transfer:${operation.operationId}`,
    });
  }
  if (operation.assignCrewId && visit.crewAssignment?.crewId !== operation.assignCrewId) {
    next.crewAssignment = {
      crewId: operation.assignCrewId,
      assignedAt: now,
      assignedBy: operation.actorId,
      assignedStaffIds: [...(operation.assignStaffIds ?? [])],
    };
    next.assignmentStatus = VISIT_ASSIGNMENT_STATUS.ASSIGNED;
  }
  return next;
}

function visitDate(visit: PackageVisitRecord): string {
  const date = visit.serviceDate ?? visit.scheduleStartDate ?? visit.schedule?.date;
  if (!date) throw new BookingError('VISIT_NOT_SCHEDULED', 'The visit has no service date', 409, 'visitId', false);
  return date;
}

function allocationOf(visit: PackageVisitRecord): { reservationId: string; ordinal: number } {
  if (!visit.reservationId || !Number.isInteger(visit.ordinal)) {
    throw new BookingError('VISIT_ALLOCATION_UNKNOWN', 'The visit has no capacity allocation reference', 409, 'visitId', false);
  }
  return { reservationId: visit.reservationId, ordinal: visit.ordinal };
}

function crewBlocker(crew: SchedulingCrew): EligibleCrew['reasonCode'] | undefined {
  try {
    assertCrewAssignable(crew);
    return undefined;
  } catch (error) {
    return error instanceof BookingError && error.code === 'CREW_TOO_SMALL' ? 'crewTooSmall' : 'crewInactive';
  }
}

function parseBody(body: unknown, kind: VisitTransferKind): { crewId?: string; date?: string } {
  const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const crewId = typeof record.crewId === 'string' ? record.crewId.trim() : undefined;
  if (crewId !== undefined && !ID.test(crewId)) throw new ValidationError('crewId is invalid');
  if (kind === VISIT_TRANSFER_KIND.REASSIGN) {
    if (!crewId) throw new ValidationError('crewId is required');
    return { crewId };
  }
  if (typeof record.date !== 'string' || !record.date.trim()) throw new ValidationError('date is required');
  return { date: record.date.trim(), ...(crewId ? { crewId } : {}) };
}

function view(operation: VisitTransferOperation): VisitTransferView {
  return {
    operationId: operation.operationId,
    visitId: operation.visitId,
    kind: operation.kind,
    status: operation.status,
    targetCrewId: operation.targetCrewId,
    targetDate: operation.targetDate,
    ...(operation.assignCrewId ? { assignedCrewId: operation.assignCrewId } : {}),
    source: operation.source,
    ...(operation.failureCode ? { failureCode: operation.failureCode } : {}),
    ...(operation.failureMessage ? { failureMessage: operation.failureMessage } : {}),
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
    ...(operation.completedAt ? { completedAt: operation.completedAt } : {}),
  };
}

function pathParam(request: LambdaRequest, name: string): string {
  return request.pathParameters?.[name]?.trim() ?? '';
}

function queryOf(request: LambdaRequest): Record<string, string | undefined> {
  const loose = request as LambdaRequest & { query?: Record<string, unknown> | null; queryStringParameters?: Record<string, unknown> | null };
  const merged: Record<string, string | undefined> = {};
  for (const source of [loose.query, loose.queryStringParameters, loose.params]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (merged[key] === undefined && typeof value === 'string') merged[key] = value;
    }
  }
  return merged;
}

function encodeHistoryToken(visitId: string, item: PackageVisitAssignmentHistoryRecord): string {
  return Buffer.from(JSON.stringify({ visitId, at: item.at, eventId: item.eventId })).toString('base64url');
}

function decodeHistoryToken(token: string | undefined, visitId: string): { at: string; eventId: string } | undefined {
  if (!token) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (parsed.visitId !== visitId || typeof parsed.at !== 'string' || typeof parsed.eventId !== 'string') throw new Error('invalid');
    return { at: parsed.at, eventId: parsed.eventId };
  } catch {
    throw new ValidationError('nextToken is invalid');
  }
}

let service: VisitTransferService | undefined;

export function getVisitTransferService(): VisitTransferService {
  service ??= new VisitTransferService();
  return service;
}
