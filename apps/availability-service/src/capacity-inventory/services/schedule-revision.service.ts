import { civilDateInTimezone, type CapacityScheduleRevisionRequest, type CapacityScheduleRevisionResult } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { planAllocations, type PlannedOccurrence } from '../domain/allocation-planner';
import { bucketKey, rebalanceDemand, type CapacityBucket } from '../domain/capacity-bucket';
import { occurrenceIdFor } from '../domain/manifest';
import { parsePreferredWeekdays, planLaterCycle, serviceDates, type RecurrencePlan, type ServiceDemand } from '../domain/recurrence';
import { ALLOCATION_STATUS, RESERVATION_STATUS } from '../domain/reservation-constants';
import { CAPACITY_ERROR, CapacityReservationError, capacityError } from '../domain/reservation-errors';
import type { AllocationManifest, PlanCapacityReservation, ReservationAllocation, ScheduleRevision } from '../domain/reservation-records';
import type { TransactAction } from '../repositories/capacity-inventory.repository';
import {
  ACTIVE_ALLOCATION_STATUSES,
  getCapacityReservationRepository,
  isTransactionContention,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import { loadCommercialUsage, loadPoolBuckets } from './allocation-candidates';
import { assertReservationsEnabled, requiredText } from './allocation-planning.service';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';
import { assertPoolAcceptsHolds, spanTokenFor } from './capacity-reservation.service';

const logger = createLogger({ service: 'availability-schedule-revision', redactPII: true });

const MAX_ATTEMPTS = 5;
/** DynamoDB's limit. One cycle moves whole or not at all. */
const MAX_TRANSACTION_ACTIONS = 100;

interface CycleChange {
  billingCycle: number;
  recurrence: RecurrencePlan;
  /** Visits that already fall on a wanted day keep their crew, capacity and identity. */
  removed: ReservationAllocation[];
  added: PlannedOccurrence[];
  buckets: CapacityBucket[];
  visitsByService: Record<string, number>;
  /** Every identity this plan ever used; a return to an earlier day is a new wash, not the old one. */
  usedOccurrenceIds: Set<string>;
}

/**
 * Moves the not-yet-started billing cycles of a confirmed plan to other weekdays. Each cycle is one
 * transaction that reserves the new visits and gives the old ones back, so the plan is never without
 * capacity and the pool is never oversold. The outcome is declarative: repeating the request changes nothing.
 */
export class ScheduleRevisionService {
  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
  ) {}

  async revise(input: { [K in keyof CapacityScheduleRevisionRequest]?: unknown }): Promise<CapacityScheduleRevisionResult> {
    assertReservationsEnabled(this.config);
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const from = input.fromBillingCycle;
    if (typeof from !== 'number' || !Number.isInteger(from) || from < 2) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'fromBillingCycle must be a later billing cycle (2 or more)');
    }
    if (!Array.isArray(input.preferredDays) || input.preferredDays.length === 0 || input.preferredDays.some((day) => typeof day !== 'string')) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'preferredDays must list 1 to 7 days');
    }
    const preferredDays = input.preferredDays as string[];
    parsePreferredWeekdays(preferredDays);

    const { reservation, original } = await this.load(reservationId);
    if (from > reservation.billingCycleCount) {
      throw capacityError(CAPACITY_ERROR.RENEWAL_CYCLE_NOT_RESERVED, `Billing cycle ${from} is not reserved`);
    }
    const cycles = Array.from({ length: reservation.billingCycleCount - from + 1 }, (_, index) => from + index);
    // Prove every cycle first, so a request that cannot be met changes nothing.
    for (const billingCycle of cycles) await this.changeFor(reservation, original, billingCycle, preferredDays);

    const result: CapacityScheduleRevisionResult = { reservationId, preferredDays, billingCycles: [] };
    for (const billingCycle of cycles) {
      try {
        result.billingCycles.push({ billingCycle, visitsByService: await this.moveCycle(reservationId, billingCycle, preferredDays) });
      } catch (error) {
        if (!(error instanceof CapacityReservationError) || result.billingCycles.length === 0) throw error;
        logger.warn({ event: 'capacity_schedule_revision_blocked', reservationId, billingCycle, code: error.reservationCode });
        return { ...result, blocked: { code: error.reservationCode, message: error.message, billingCycle } };
      }
    }
    recordCapacityMetric(CAPACITY_METRIC.SCHEDULE_REVISED);
    logger.info({ event: 'capacity_schedule_revised', reservationId, fromBillingCycle: from, cycles: cycles.length });
    return result;
  }

  private async load(reservationId: string): Promise<{ reservation: PlanCapacityReservation; original: AllocationManifest }> {
    const reservation = await this.repository.getReservation(reservationId);
    if (!reservation) throw capacityError(CAPACITY_ERROR.RESERVATION_NOT_FOUND, `Reservation ${reservationId} not found`);
    if (reservation.status !== RESERVATION_STATUS.CONFIRMED) {
      throw capacityError(CAPACITY_ERROR.RESERVATION_STATE_CONFLICT, `Reservation is ${reservation.status}`, { status: reservation.status });
    }
    if (reservation.renewalReleasedFromCycle !== undefined) {
      throw capacityError(CAPACITY_ERROR.RENEWAL_CYCLE_RELEASED, 'The plan no longer renews, so it has no later cycles to change');
    }
    if (reservation.renewalOperation) {
      throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'A renewal operation is in progress for this reservation');
    }
    const original = await this.repository.getManifest(reservation.manifestId);
    if (!original) throw capacityError(CAPACITY_ERROR.MANIFEST_NOT_FOUND, `Manifest ${reservation.manifestId} not found`);
    return { reservation, original };
  }

  private async moveCycle(reservationId: string, billingCycle: number, preferredDays: string[]): Promise<Record<string, number>> {
    for (let attempt = 1; ; attempt += 1) {
      const { reservation, original } = await this.load(reservationId);
      const change = await this.changeFor(reservation, original, billingCycle, preferredDays);
      try {
        await this.commit(reservation, original, change, preferredDays);
        return change.visitsByService;
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError) && !isTransactionContention(error)) throw error;
        if (attempt >= MAX_ATTEMPTS) {
          throw capacityError(CAPACITY_ERROR.INVENTORY_REVISION_CHANGED, 'Inventory or the reservation kept changing; ask again');
        }
        await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt + Math.floor(Math.random() * 20)));
      }
    }
  }

  private async changeFor(
    reservation: PlanCapacityReservation,
    original: AllocationManifest,
    billingCycle: number,
    preferredDays: string[],
  ): Promise<CycleChange> {
    const recurrence = planLaterCycle({
      billingPeriod: original.billingPeriod,
      anchorDate: original.planningStartDate,
      billingCycle,
      services: original.services,
      preferredDays,
    });
    if (recurrence.planningStartDate <= civilDateInTimezone(this.clock.now(), original.timezone)) {
      throw capacityError(CAPACITY_ERROR.START_DATE_NOT_PERMITTED, `Billing cycle ${billingCycle} has already started`);
    }
    const poolId = reservation.capacityPoolId;
    const pool = await this.repository.getPool(poolId);
    assertPoolAcceptsHolds(pool, poolId, this.clock.now().toISOString());

    const [cycle] = recurrence.cycles;
    const all = await this.repository.listAllocations(reservation.reservationId);
    const owned = all.filter(
      (item) => item.billingCycle === billingCycle && ACTIVE_ALLOCATION_STATUSES.includes(item.status),
    );
    const removed: ReservationAllocation[] = [];
    const missing: ServiceDemand[] = [];
    for (const service of cycle.services) {
      const wanted = new Set(serviceDates(service, cycle));
      const visits = [...new Set(owned.filter((item) => item.serviceId === service.serviceId).map((item) => item.ordinal))]
        .map((ordinal) => owned.filter((item) => item.ordinal === ordinal))
        .sort((left, right) => left[0].date.localeCompare(right[0].date));
      const kept = visits.filter((parts) => wanted.has(parts[0].date)).slice(0, service.occurrences);
      removed.push(...visits.filter((parts) => !kept.includes(parts)).flat());
      const taken = new Set(kept.map((parts) => parts[0].date));
      const occurrences = service.occurrences - kept.length;
      if (occurrences > 0) missing.push({ ...service, occurrences, eligibleDates: [...wanted].filter((date) => !taken.has(date)) });
    }
    const buckets = await loadPoolBuckets(this.repository, poolId, recurrence, []);
    const change = {
      billingCycle,
      recurrence,
      removed,
      buckets,
      usedOccurrenceIds: new Set(all.map((item) => item.occurrenceId)),
      visitsByService: Object.fromEntries(cycle.services.map((service) => [service.serviceId, service.occurrences])),
    };
    if (missing.length === 0) return { ...change, added: [] };
    const plan = planAllocations({
      capacityPoolId: poolId,
      offeringId: original.offeringId,
      visitWindow: original.visitWindow,
      recurrence: { ...recurrence, cycles: [{ ...cycle, services: missing }] },
      buckets,
      commercialUsage: await loadCommercialUsage(this.repository, poolId, buckets),
      ignoreCommercialLimits: true,
      preferredCrewIds: [...new Set(owned.map((item) => item.crewId))].sort(),
      ...(pool?.coverageThrough ? { coverageThrough: pool.coverageThrough } : {}),
    });
    if (!plan.ok) throw capacityError(plan.code, plan.message, { ...plan.details, billingCycle });
    return { ...change, added: plan.occurrences };
  }

  private async commit(
    reservation: PlanCapacityReservation,
    original: AllocationManifest,
    change: CycleChange,
    preferredDays: string[],
  ): Promise<void> {
    const now = this.clock.now().toISOString();
    const paid = (reservation.paidBillingCycles ?? []).includes(change.billingCycle);
    const status = paid ? ALLOCATION_STATUS.CONFIRMED : ALLOCATION_STATUS.RENEWAL_RESERVED;
    const added = change.added.flatMap((occurrence, index) => {
      const ordinal = reservation.expectedOccurrences + index + 1;
      return occurrence.parts.map((share, part): ReservationAllocation => ({
        reservationId: reservation.reservationId,
        ordinal,
        part,
        allocationLineId: `${reservation.reservationId}#revision#${ordinal}`,
        occurrenceId: unusedOccurrenceId(reservation.planId, occurrence, change.usedOccurrenceIds),
        billingCycle: change.billingCycle,
        serviceId: occurrence.serviceId,
        serviceDate: occurrence.serviceDate,
        capacityPoolId: share.capacityPoolId,
        date: share.date,
        crewId: share.crewId,
        blockId: share.blockId,
        crewMinutes: share.crewMinutes,
        expectedSupplyRevision: share.expectedSupplyRevision,
        spanOut: share.spanOut,
        ...(share.commercial ? { commercialCommitmentId: share.commercial.commitmentId } : {}),
        chunkIndex: 0,
        status,
        version: 1,
        updatedAt: now,
      }));
    });
    const revisions = nextRevisions(reservation.scheduleRevisions ?? [], change.billingCycle, preferredDays, now);
    if (added.length === 0 && change.removed.length === 0 && revisions === reservation.scheduleRevisions) return;

    const sum = (items: readonly ReservationAllocation[]) => items.reduce((total, item) => total + item.crewMinutes, 0);
    const minutes = sum(added) - sum(change.removed);
    const count = added.length - change.removed.length;
    const next: PlanCapacityReservation = {
      ...reservation,
      expectedOccurrences: reservation.expectedOccurrences + change.added.length,
      expectedAllocations: reservation.expectedAllocations + added.length,
      requiredCrewMinutes: reservation.requiredCrewMinutes + sum(added),
      ...(paid
        ? { confirmedMinutes: reservation.confirmedMinutes + minutes, confirmedAllocations: reservation.confirmedAllocations + count }
        : { renewalReservedMinutes: reservation.renewalReservedMinutes + minutes, renewalReservedAllocations: reservation.renewalReservedAllocations + count }),
      releasedMinutes: reservation.releasedMinutes + sum(change.removed),
      releasedAllocations: reservation.releasedAllocations + change.removed.length,
      scheduleRevisions: revisions,
      version: reservation.version + 1,
      updatedAt: now,
    };
    const fence = await this.repository.getPoolFence(reservation.capacityPoolId);
    if (fence && !fence.salesOpen) {
      throw capacityError(CAPACITY_ERROR.CAPACITY_SALES_CLOSED, `V2 capacity is closed for this pool (scope state ${fence.state})`);
    }
    const actions: TransactAction[] = [
      this.repository.reservationPutAction(next, reservation.version),
      this.repository.poolHoldGuardAction(reservation.capacityPoolId, now),
      this.repository.poolActivationGuardAction(reservation.capacityPoolId, {
        requireAuthoritative: fence !== null,
        ...(fence ? { activationVersion: fence.activationVersion } : {}),
      }),
      ...this.bucketActions(reservation.reservationId, added, change, paid, now),
      ...added.map((allocation) => this.repository.allocationCreateAction(allocation)),
      ...change.removed.map((allocation) =>
        this.repository.allocationPutAction({ ...allocation, status: ALLOCATION_STATUS.RELEASED, version: allocation.version + 1, updatedAt: now }, allocation.version),
      ),
      ...this.usageActions(added, change.removed, now),
    ];
    if (actions.length > MAX_TRANSACTION_ACTIONS) {
      throw capacityError(CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION, 'One billing cycle has too many visits to move atomically');
    }
    await this.repository.transact(actions);
  }

  /** One balanced write per bucket, whichever way its minutes move. The version check proves nothing changed since planning. */
  private bucketActions(
    reservationId: string,
    added: readonly ReservationAllocation[],
    change: CycleChange,
    paid: boolean,
    now: string,
  ): TransactAction[] {
    const stored = new Map(change.buckets.map((bucket) => [bucketKey(bucket), bucket]));
    const touched = new Map<string, { added: ReservationAllocation[]; removed: ReservationAllocation[] }>();
    const entry = (item: ReservationAllocation) => {
      const key = bucketKey(item);
      if (!touched.has(key)) touched.set(key, { added: [], removed: [] });
      return touched.get(key)!;
    };
    for (const item of added) entry(item).added.push(item);
    for (const item of change.removed) entry(item).removed.push(item);
    return [...touched].map(([key, items]) => {
      const bucket = stored.get(key);
      if (!bucket) throw capacityError(CAPACITY_ERROR.RECONCILIATION_REQUIRED, 'A bucket this plan owns is missing', { bucket: key });
      const delta = [...items.added.map((item) => item.crewMinutes), ...items.removed.map((item) => -item.crewMinutes)].reduce((sum, value) => sum + value, 0);
      const next: CapacityBucket = {
        ...rebalanceDemand(bucket, bucket.heldMinutes, bucket.soldMinutes + delta),
        renewalReservedMinutes: (bucket.renewalReservedMinutes ?? 0) + (paid ? 0 : delta),
        version: bucket.version + 1,
        updatedAt: now,
      };
      if (items.removed.some((item) => item.spanOut && spanTokenFor(reservationId, item.ordinal) === next.spanOutLineId)) delete next.spanOutLineId;
      const crossing = items.added.find((item) => item.spanOut);
      if (crossing) next.spanOutLineId = spanTokenFor(reservationId, crossing.ordinal);
      return this.repository.bucketReplaceAction(next, bucket.version);
    });
  }

  /** Visits-per-date counters. A date and commitment both gained and lost nets out, because a row may be written only once. */
  private usageActions(added: readonly ReservationAllocation[], removed: readonly ReservationAllocation[], now: string): TransactAction[] {
    const usage = (item: ReservationAllocation) => ({ ...item, commitmentId: item.commercialCommitmentId });
    const key = (item: ReservationAllocation) => `${item.date}|${item.commercialCommitmentId}`;
    const left = [...removed];
    const gained = added.filter((item) => {
      const index = left.findIndex((other) => key(other) === key(item));
      if (index < 0) return true;
      left.splice(index, 1);
      return false;
    });
    return [
      ...this.repository.commercialUsageActions(gained.map(usage), 1, now),
      ...this.repository.commercialUsageActions(left.map(usage), -1, now),
    ];
  }
}

/** A moved visit keeps the identity of its original day, so the day alone does not prove an identity is free. */
function unusedOccurrenceId(planId: string, occurrence: PlannedOccurrence, used: ReadonlySet<string>): string {
  for (let ordinal = 1; ; ordinal += 1) {
    const id = occurrenceIdFor(planId, occurrence.serviceId, occurrence.serviceDate, ordinal);
    if (!used.has(id)) return id;
  }
}

/** Cycles move in ascending order, so the first moved cycle opens the revision and the rest fall under it. */
function nextRevisions(current: ScheduleRevision[], billingCycle: number, preferredDays: string[], now: string): ScheduleRevision[] {
  const covering = current.filter((item) => item.fromBillingCycle <= billingCycle).pop();
  if (covering && covering.preferredDays.join() === preferredDays.join() && current[current.length - 1] === covering) return current;
  return [
    ...current.filter((item) => item.fromBillingCycle < billingCycle),
    { revision: Math.max(0, ...current.map((item) => item.revision)) + 1, fromBillingCycle: billingCycle, preferredDays, revisedAt: now },
  ];
}

let service: ScheduleRevisionService | undefined;

export function getScheduleRevisionService(): ScheduleRevisionService {
  service ??= new ScheduleRevisionService();
  return service;
}
