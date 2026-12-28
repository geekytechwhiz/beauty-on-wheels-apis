import { randomUUID } from 'node:crypto';

import { civilDateInTimezone, type CapacityRenewalExtensionResult } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { planAllocations, type AllocationPlanResult } from '../domain/allocation-planner';
import { addCalendarMonths, addDays } from '../domain/calendar';
import { checksumOf, manifestChecksum, occurrenceIdFor, sha256 } from '../domain/manifest';
import { cycleBounds, planLaterCycle, type RecurrencePlan } from '../domain/recurrence';
import { ALLOCATION_STATUS, RESERVATION_STATUS } from '../domain/reservation-constants';
import { CAPACITY_ERROR, CapacityReservationError, capacityError } from '../domain/reservation-errors';
import {
  preferredDaysForCycle,
  type AllocationManifest,
  type AllocationManifestLine,
  type PlanCapacityReservation,
  type ReservationAllocation,
} from '../domain/reservation-records';
import type { TransactAction } from '../repositories/capacity-inventory.repository';
import {
  ACTIVE_ALLOCATION_STATUSES,
  getCapacityReservationRepository,
  isTransactionContention,
  type BucketRef,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import { loadCommercialUsage, loadPoolBuckets } from './allocation-candidates';
import { assertReservationsEnabled, crewMinutesOf, IDEMPOTENCY_SCOPE, requiredText } from './allocation-planning.service';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';
import { assertPoolAcceptsHolds, spanTokenFor } from './capacity-reservation.service';

const logger = createLogger({ service: 'availability-renewal-extension', redactPII: true });

const MAX_ATTEMPTS = 5;
/** Enough for a plan that missed several months of extensions; the caller simply asks again for more. */
const MAX_CYCLES_PER_CALL = 6;
/** DynamoDB's limit. One cycle is written whole or not at all. */
const MAX_TRANSACTION_ACTIONS = 100;

type SuccessfulPlan = Extract<AllocationPlanResult, { ok: true }>;

/**
 * Keeps an auto-renewing plan reserved through the rolling horizon after its
 * first six months. Each missing cycle is planned from the plan's own purchase
 * snapshot (never the current Catalog), on its original start date, and joins the
 * confirmed reservation as renewal-reserved capacity in one transaction. The
 * cycle count on the reservation is the idempotency guard: a repeated or
 * concurrent call can only add the next missing cycle once.
 */
export class RenewalExtensionService {
  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    private readonly newId: () => string = randomUUID,
  ) {}

  async extend(input: { reservationId?: unknown }): Promise<CapacityRenewalExtensionResult> {
    assertReservationsEnabled(this.config);
    const reservationId = requiredText(input.reservationId, 'reservationId');
    let reservation = await this.requireExtendable(reservationId);
    const original = await this.repository.getManifest(reservation.manifestId);
    if (!original) throw capacityError(CAPACITY_ERROR.MANIFEST_NOT_FOUND, `Manifest ${reservation.manifestId} not found`);
    if (!original.autoRenew) {
      throw capacityError(CAPACITY_ERROR.RENEWAL_CYCLE_NOT_RESERVED, 'Only auto-renewing plans reserve further billing cycles');
    }

    let conflicts = 0;
    let added = 0;
    for (;;) {
      const today = civilDateInTimezone(this.clock.now(), original.timezone);
      const billingCycle = reservation.billingCycleCount + 1;
      const bounds = cycleBounds(original.billingPeriod, original.planningStartDate, billingCycle - 1);
      const nextEligibleDate = this.eligibleOn(bounds.endDateExclusive);
      if (nextEligibleDate > today || added >= MAX_CYCLES_PER_CALL) return this.result(reservation, nextEligibleDate);
      try {
        reservation = await this.addCycle(reservation, original, billingCycle, today);
        added += 1;
        conflicts = 0;
      } catch (error) {
        if (error instanceof CapacityReservationError) {
          recordCapacityMetric(CAPACITY_METRIC.RENEWAL_EXTENSION_BLOCKED);
          logger.warn({ event: 'capacity_renewal_extension_blocked', reservationId, billingCycle, code: error.reservationCode });
          return this.result(reservation, nextEligibleDate, { code: error.reservationCode, message: error.message, billingCycle, ...bounds });
        }
        if (!(error instanceof ConditionalWriteConflictError) && !isTransactionContention(error)) throw error;
        conflicts += 1;
        if (conflicts >= MAX_ATTEMPTS) {
          return this.result(reservation, nextEligibleDate, {
            code: CAPACITY_ERROR.INVENTORY_REVISION_CHANGED,
            message: 'Inventory or the reservation kept changing; ask again',
            billingCycle,
            ...bounds,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** conflicts + Math.floor(Math.random() * 20)));
        reservation = await this.requireExtendable(reservationId);
      }
    }
  }

  private async requireExtendable(reservationId: string): Promise<PlanCapacityReservation> {
    const reservation = await this.repository.getReservation(reservationId);
    if (!reservation) throw capacityError(CAPACITY_ERROR.RESERVATION_NOT_FOUND, `Reservation ${reservationId} not found`);
    if (reservation.status !== RESERVATION_STATUS.CONFIRMED) {
      throw capacityError(CAPACITY_ERROR.RESERVATION_STATE_CONFLICT, `Reservation is ${reservation.status}`, { status: reservation.status });
    }
    if (reservation.renewalReleasedFromCycle !== undefined) {
      throw capacityError(CAPACITY_ERROR.RENEWAL_CYCLE_RELEASED, 'Renewal capacity was already given back; the plan no longer renews');
    }
    if (reservation.renewalOperation) {
      throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Another renewal operation is in progress for this reservation');
    }
    return reservation;
  }

  /** First day whose horizon reaches the end of the cycle (month ends clamp, so step forward to the exact day). */
  private eligibleOn(endDateExclusive: string): string {
    let date = addCalendarMonths(endDateExclusive, -this.config.horizonMonths);
    while (addCalendarMonths(date, this.config.horizonMonths) < endDateExclusive) date = addDays(date, 1);
    return date;
  }

  private async addCycle(
    reservation: PlanCapacityReservation,
    original: AllocationManifest,
    billingCycle: number,
    today: string,
  ): Promise<PlanCapacityReservation> {
    const recurrence = planLaterCycle({
      billingPeriod: original.billingPeriod,
      anchorDate: original.planningStartDate,
      billingCycle,
      services: original.services,
      preferredDays: preferredDaysForCycle(reservation, billingCycle, original.visitWindow.preferredDays),
    });
    if (recurrence.planningStartDate < today) {
      throw capacityError(CAPACITY_ERROR.START_DATE_NOT_PERMITTED, `Billing cycle ${billingCycle} has already started`);
    }
    const poolId = reservation.capacityPoolId;
    const pool = await this.repository.getPool(poolId);
    assertPoolAcceptsHolds(pool, poolId, this.clock.now().toISOString());
    const fence = await this.repository.getPoolFence(poolId);
    if (fence && !fence.salesOpen) {
      throw capacityError(CAPACITY_ERROR.CAPACITY_SALES_CLOSED, `V2 capacity is closed for this pool (scope state ${fence.state})`);
    }
    const buckets = await loadPoolBuckets(this.repository, poolId, recurrence, []);
    const plan = planAllocations({
      capacityPoolId: poolId,
      offeringId: original.offeringId,
      visitWindow: original.visitWindow,
      recurrence,
      buckets,
      commercialUsage: await loadCommercialUsage(this.repository, poolId, buckets),
      ignoreCommercialLimits: true,
      preferredCrewIds: await this.customerCrews(reservation),
      ...(pool?.coverageThrough ? { coverageThrough: pool.coverageThrough } : {}),
    });
    if (!plan.ok) throw capacityError(plan.code, plan.message, plan.details);

    const { header, lines } = this.manifestFor(reservation, original, recurrence, plan, pool!.activeInventoryRevision);
    const now = this.clock.now().toISOString();
    const allocations = lines.flatMap((line) => this.allocationsOf(reservation.reservationId, line, now));
    const minutes = allocations.reduce((sum, item) => sum + item.crewMinutes, 0);
    const next: PlanCapacityReservation = {
      ...reservation,
      billingCycleCount: billingCycle,
      expectedOccurrences: reservation.expectedOccurrences + lines.length,
      expectedAllocations: reservation.expectedAllocations + allocations.length,
      requiredCrewMinutes: reservation.requiredCrewMinutes + minutes,
      renewalReservedMinutes: reservation.renewalReservedMinutes + minutes,
      renewalReservedAllocations: reservation.renewalReservedAllocations + allocations.length,
      renewalExtensions: [
        ...(reservation.renewalExtensions ?? []),
        { billingCycle, startDate: recurrence.planningStartDate, endDateExclusive: recurrence.planningEndDateExclusive, manifestId: header.manifestId },
      ],
      version: reservation.version + 1,
      updatedAt: now,
    };
    const actions: TransactAction[] = [
      this.repository.reservationPutAction(next, reservation.version),
      this.repository.poolHoldGuardAction(poolId, now),
      this.repository.poolActivationGuardAction(poolId, {
        requireAuthoritative: fence !== null,
        ...(fence ? { activationVersion: fence.activationVersion } : {}),
      }),
      ...this.bucketActions(reservation.reservationId, allocations, now),
      ...allocations.map((allocation) => this.repository.allocationCreateAction(allocation)),
      ...this.repository.commercialUsageActions(
        allocations.map((item) => ({ ...item, commitmentId: item.commercialCommitmentId })),
        1,
        now,
      ),
    ];
    if (actions.length > MAX_TRANSACTION_ACTIONS) {
      throw capacityError(CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION, 'One billing cycle has too many visits to reserve atomically');
    }
    // The manifest is only reachable through the reservation, so a lost race leaves nothing visible.
    await this.repository.createManifest(header, lines, {
      scope: IDEMPOTENCY_SCOPE.EXTEND,
      keyHash: sha256(`${reservation.reservationId}|${billingCycle}|${header.manifestId}`),
      requestChecksum: header.requestChecksum,
      resourceId: header.manifestId,
      createdAt: now,
    });
    await this.repository.transact(actions);
    recordCapacityMetric(CAPACITY_METRIC.RENEWAL_CYCLE_EXTENDED);
    logger.info({ event: 'capacity_renewal_cycle_extended', reservationId: reservation.reservationId, billingCycle, crewMinutes: minutes });
    return next;
  }

  /** Crews of the customer's latest reserved visits, so the next cycle stays with the people who already come. */
  private async customerCrews(reservation: PlanCapacityReservation): Promise<string[]> {
    const active = (await this.repository.listAllocations(reservation.reservationId)).filter((item) => ACTIVE_ALLOCATION_STATUSES.includes(item.status));
    const latest = Math.max(0, ...active.map((item) => item.billingCycle));
    return [...new Set(active.filter((item) => item.billingCycle === latest).map((item) => item.crewId))].sort();
  }

  private allocationsOf(reservationId: string, line: AllocationManifestLine, now: string): ReservationAllocation[] {
    return line.bucketAllocations.map((share, part) => ({
      reservationId,
      ordinal: line.ordinal,
      part,
      allocationLineId: line.allocationLineId,
      occurrenceId: line.occurrenceId,
      billingCycle: line.billingCycle,
      serviceId: line.serviceId,
      serviceDate: line.serviceDate,
      capacityPoolId: share.capacityPoolId,
      date: share.date,
      crewId: share.crewId,
      blockId: share.blockId,
      crewMinutes: share.crewMinutes,
      expectedSupplyRevision: share.expectedSupplyRevision,
      spanOut: share.spanOut,
      ...(share.commercial ? { commercialCommitmentId: share.commercial.commitmentId } : {}),
      chunkIndex: 0,
      status: ALLOCATION_STATUS.RENEWAL_RESERVED,
      version: 1,
      updatedAt: now,
    }));
  }

  /** One write per bucket: a transaction may not touch the same item twice. */
  private bucketActions(reservationId: string, allocations: readonly ReservationAllocation[], now: string): TransactAction[] {
    const groups = new Map<string, ReservationAllocation[]>();
    for (const allocation of allocations) {
      const key = `${allocation.date}|${allocation.crewId}|${allocation.blockId}`;
      groups.set(key, [...(groups.get(key) ?? []), allocation]);
    }
    return [...groups.values()].map((group) => {
      const { capacityPoolId, date, crewId, blockId, expectedSupplyRevision } = group[0];
      const ref: BucketRef = { capacityPoolId, date, crewId, blockId };
      const crossing = group.find((item) => item.spanOut);
      return this.repository.bucketRenewalReserveAction(
        ref,
        group.reduce((sum, item) => sum + item.crewMinutes, 0),
        expectedSupplyRevision,
        crossing ? spanTokenFor(reservationId, crossing.ordinal) : undefined,
        now,
      );
    });
  }

  private manifestFor(
    reservation: PlanCapacityReservation,
    original: AllocationManifest,
    recurrence: RecurrencePlan,
    plan: SuccessfulPlan,
    sourceInventoryRevision: number,
  ): { header: AllocationManifest; lines: AllocationManifestLine[] } {
    const manifestId = this.newId();
    const [cycle] = recurrence.cycles;
    const lines: AllocationManifestLine[] = plan.occurrences.map((occurrence, index) => {
      const ordinal = reservation.expectedOccurrences + index + 1;
      return {
        manifestId,
        ordinal,
        allocationLineId: `${manifestId}#${ordinal}`,
        occurrenceId: occurrenceIdFor(reservation.planId, occurrence.serviceId, occurrence.serviceDate),
        billingCycle: occurrence.billingCycle,
        cycleOccurrence: occurrence.cycleOccurrence,
        serviceId: occurrence.serviceId,
        serviceDate: occurrence.serviceDate,
        visitWindowId: original.visitWindow.visitWindowId,
        vendorId: reservation.vendorId,
        capacityPoolId: reservation.capacityPoolId,
        crewResourceId: occurrence.crewId,
        requiredCrewMinutes: occurrence.crewMinutes,
        bucketAllocations: occurrence.parts,
      };
    });
    const { checksum: _originalChecksum, ...snapshot } = original;
    const header: Omit<AllocationManifest, 'checksum'> = {
      ...snapshot,
      manifestId,
      planningStartDate: recurrence.planningStartDate,
      planningEndDateExclusive: recurrence.planningEndDateExclusive,
      billingCycleCount: 1,
      billingCycles: [
        {
          billingCycle: cycle.billingCycle,
          startDate: cycle.startDate,
          endDateExclusive: cycle.endDateExclusive,
          serviceOccurrences: recurrence.totalServiceOccurrences,
          crewMinutes: crewMinutesOf(plan.occurrences),
        },
      ],
      unplannedTrailingDays: 0,
      totalServiceOccurrences: recurrence.totalServiceOccurrences,
      totalCrewMinutes: crewMinutesOf(plan.occurrences),
      vendorId: reservation.vendorId,
      capacityPoolId: reservation.capacityPoolId,
      sourceInventoryRevision,
      distinctCrewCount: plan.distinctCrewCount,
      lineCount: lines.length,
      requestChecksum: checksumOf({ reservationId: reservation.reservationId, billingCycle: cycle.billingCycle }),
      createdAt: this.clock.now().toISOString(),
    };
    return { header: { ...header, checksum: manifestChecksum(header, lines) }, lines };
  }

  private result(
    reservation: PlanCapacityReservation,
    nextEligibleDate: string,
    blocked?: CapacityRenewalExtensionResult['blocked'],
  ): CapacityRenewalExtensionResult {
    return {
      reservationId: reservation.reservationId,
      billingCycleCount: reservation.billingCycleCount,
      extensions: reservation.renewalExtensions ?? [],
      nextEligibleDate,
      ...(blocked ? { blocked } : {}),
    };
  }
}

let service: RenewalExtensionService | undefined;

export function getRenewalExtensionService(): RenewalExtensionService {
  service ??= new RenewalExtensionService();
  return service;
}
