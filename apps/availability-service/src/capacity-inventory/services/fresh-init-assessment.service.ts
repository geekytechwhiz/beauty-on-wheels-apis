import { createLogger } from '@api-hub/observability';

import { HOLD_STATUS, ALLOCATION_STATUS as LEGACY_ALLOCATION_STATUS } from '../../domain/constants';
import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import type { CapacityActivationScope } from '../domain/activation';
import { addCalendarMonths, addDays, eachDate } from '../domain/calendar';
import {
  FRESH_INIT_CHECK,
  freshInitCheck,
  obligationCount,
  type FreshInitAssessment,
  type FreshInitCheckResult,
} from '../domain/fresh-init';
import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import { bookingObligationsProviderFromEnv, type BookingObligationsProvider } from '../integrations/booking-obligations.client';
import { getCapacityActivationRepository, type CapacityActivationRepository } from '../repositories/capacity-activation.repository';
import { systemClock, type Clock } from './capacity-generation.service';

const logger = createLogger({ service: 'availability-fresh-init-assessment', redactPII: true });

/** Legacy holds are swept up to this far behind (matches EXPIRY_LOOKBACK_HOURS) ... */
const HOLD_LOOKBACK_HOURS = 48;
/** ... and are never created further ahead than the longest hold TTL. */
const HOLD_LOOKAHEAD_HOURS = 24;

/** V2 footprint and ownership facts the activation service already computed for the same gates. */
export interface ScopeCapacityFacts {
  consumedMinutes: number;
  ownedMinutes: number;
  consumedBucketKeys: string[];
  poolsOutsideClosure: readonly string[];
  /** Scope pools whose activation fence names another scope. */
  foreignFencedPools: readonly string[];
}

/**
 * Proves, read-only and server-side, that a fresh-init scope holds no customer
 * obligations: nothing paid or awaiting payment in Booking, no live legacy
 * reservation on the scope's vendors, no V2 minutes already debited and no crew
 * shared with another scope. The result is evidence for the activation gates;
 * it never changes capacity.
 */
export class FreshInitAssessmentService {
  constructor(
    private readonly repository: CapacityActivationRepository = getCapacityActivationRepository(),
    private readonly bookings: BookingObligationsProvider | undefined = bookingObligationsProviderFromEnv(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
  ) {}

  async assess(
    scope: CapacityActivationScope,
    facts: ScopeCapacityFacts,
    meta: { assessmentId: string; actor: string },
  ): Promise<FreshInitAssessment> {
    if (!this.bookings) {
      throw capacityError(
        CAPACITY_ERROR.DEPENDENCY_MISCONFIGURED,
        'BOOKING_CAPACITY_SCOPE_OBLIGATIONS_FUNCTION is not configured; fresh initialization cannot be proven',
      );
    }
    const now = this.clock.now();
    const today = now.toISOString().slice(0, 10);
    const horizonThrough = addDays(addCalendarMonths(today, this.config.horizonMonths), -1);

    const booking = await this.bookings.summarize({
      communityIds: scope.communityIds,
      vendorIds: scope.vendorIds,
      correlationId: `fresh-init-${scope.scopeId}-${meta.assessmentId}`,
    });
    const legacy = await this.legacyReservations(scope, now, today, horizonThrough);

    const checks: FreshInitCheckResult[] = [
      freshInitCheck(
        FRESH_INIT_CHECK.PAID_OBLIGATIONS,
        booking.paidPlans + booking.activeBookings + booking.activeVisits,
        [...booking.samples.paidPlanIds, ...booking.samples.bookingIds, ...booking.samples.visitIds],
        `paidPlans=${booking.paidPlans} activeBookings=${booking.activeBookings} activeVisits=${booking.activeVisits}`,
      ),
      freshInitCheck(FRESH_INIT_CHECK.ACTIVE_LEGACY_RESERVATIONS, legacy.count, legacy.sampleIds, legacy.detail),
      freshInitCheck(
        FRESH_INIT_CHECK.OUTSTANDING_PAYMENT_ATTEMPTS,
        booking.pendingPaymentPlans + booking.openPaymentAttempts,
        [...booking.samples.pendingPaymentPlanIds, ...booking.samples.paymentIds],
        `pendingPaymentPlans=${booking.pendingPaymentPlans} openPaymentAttempts=${booking.openPaymentAttempts}`,
      ),
      // Before the first V2 sale any debited minute is orphaned; afterwards V2 owns
      // minutes legitimately and the balancesReconciled gate proves every one is owned.
      freshInitCheck(
        FRESH_INIT_CHECK.ORPHANED_ALLOCATIONS,
        scope.firstV2SaleAt ? 0 : Math.max(facts.consumedMinutes, facts.ownedMinutes),
        scope.firstV2SaleAt ? [] : facts.consumedBucketKeys,
        `bucketMinutes=${facts.consumedMinutes} ownedMinutes=${facts.ownedMinutes} (count is minutes)`,
      ),
      freshInitCheck(
        FRESH_INIT_CHECK.CONFLICTING_RESOURCE_OWNERSHIP,
        facts.poolsOutsideClosure.length + facts.foreignFencedPools.length,
        [...facts.poolsOutsideClosure, ...facts.foreignFencedPools],
        'pools share crews outside the scope or are fenced by another scope',
      ),
      freshInitCheck(FRESH_INIT_CHECK.SOURCE_COMPLETE, booking.complete ? 0 : 1, [], 'Booking could not enumerate every record; not proven empty'),
    ];
    const legacyObligationCount = obligationCount(checks);
    const assessment: FreshInitAssessment = {
      assessmentId: meta.assessmentId,
      sourceSnapshotId: `booking@${booking.snapshotAt}`,
      assessedAt: now.toISOString(),
      assessedBy: meta.actor,
      horizonThrough,
      checks,
      legacyObligationCount,
      verified: checks.every((check) => check.passed),
    };
    logger.info({
      event: 'capacity_fresh_init_assessed',
      scopeId: scope.scopeId,
      assessmentId: meta.assessmentId,
      verified: assessment.verified,
      legacyObligationCount,
      failed: checks.filter((check) => !check.passed).map((check) => check.check),
    });
    return assessment;
  }

  private async legacyReservations(
    scope: CapacityActivationScope,
    now: Date,
    today: string,
    horizonThrough: string,
  ): Promise<{ count: number; sampleIds: string[]; detail: string }> {
    const vendors = new Set(scope.vendorIds);
    const sampleIds: string[] = [];
    let holds = 0;
    const seenHolds = new Set<string>();
    for (const bucket of hourBuckets(now, HOLD_LOOKBACK_HOURS, HOLD_LOOKAHEAD_HOURS)) {
      for (const hold of await this.repository.listLegacyHoldsInExpiryBucket(bucket)) {
        if (hold.status !== HOLD_STATUS.ACTIVE || !hold.vendorId || !vendors.has(hold.vendorId)) continue;
        const id = hold.holdId ?? `${bucket}:${seenHolds.size}`;
        if (seenHolds.has(id)) continue;
        seenHolds.add(id);
        holds += 1;
        sampleIds.push(`hold:${id}`);
      }
    }

    let visitReservations = 0;
    let slotAllocations = 0;
    for (const vendorId of scope.vendorIds) {
      for (const reservation of await this.repository.listLegacyVisitReservations(vendorId)) {
        if (reservation.status !== 'booked') continue;
        visitReservations += 1;
        sampleIds.push(`visitReservation:${reservation.bookingId ?? vendorId}`);
      }
      for (const branchId of await this.repository.listLegacyBranchIds(vendorId)) {
        for (const date of eachDate(today, horizonThrough)) {
          for (const allocation of await this.repository.listLegacySlotAllocations(vendorId, branchId, date)) {
            if (allocation.status !== LEGACY_ALLOCATION_STATUS.CONFIRMED) continue;
            slotAllocations += 1;
            sampleIds.push(`slotAllocation:${allocation.bookingId ?? `${branchId}:${date}`}`);
          }
        }
      }
    }
    return {
      count: holds + visitReservations + slotAllocations,
      sampleIds,
      detail: `activeHolds=${holds} visitReservations=${visitReservations} slotAllocations=${slotAllocations}`,
    };
  }
}

function hourBuckets(now: Date, back: number, ahead: number): string[] {
  const start = new Date(now);
  start.setUTCMinutes(0, 0, 0);
  const buckets: string[] = [];
  for (let offset = -back; offset <= ahead; offset += 1) {
    buckets.push(new Date(start.getTime() + offset * 3_600_000).toISOString().slice(0, 13));
  }
  return buckets;
}
