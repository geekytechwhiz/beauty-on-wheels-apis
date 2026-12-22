import { createLogger } from '@api-hub/observability';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { daysBetweenInclusive, eachDate, eachMonth, isCivilDateString } from '../domain/calendar';
import { CONFLICT_KIND } from '../domain/constants';
import { bucketKey } from '../domain/capacity-bucket';
import { ALLOCATION_STATUS } from '../domain/reservation-constants';
import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import {
  getCapacityReservationRepository,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import { requiredText } from './allocation-planning.service';
import { CapacityConflictRecorder } from './capacity-conflicts';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-reservation-audit', redactPII: true });

export interface BucketDrift {
  date: string;
  crewId: string;
  blockId: string;
  bucketHeldMinutes: number;
  ownedHeldMinutes: number;
  bucketSoldMinutes: number;
  ownedSoldMinutes: number;
  bucketRenewalReservedMinutes: number;
  ownedRenewalReservedMinutes: number;
}

export interface PoolAuditResult {
  drift: BucketDrift[];
  bucketsChecked: number;
  /** Held plus sold minutes recorded on buckets (sold includes renewal-reserved). */
  consumedMinutes: number;
  /** Held plus sold minutes owned by allocation rows. */
  ownedMinutes: number;
  consumedBucketKeys: string[];
}

export interface ReservationDrift {
  reservationId: string;
  field: string;
  recorded: number;
  owned: number;
}

/**
 * Proves the core invariant: every bucket's held/sold minutes equal the sum of
 * its active ownership records, and every reservation's counters equal its own
 * ownership. Drift opens a `reservationBalanceDrift` conflict; nothing is
 * auto-corrected because the correct side cannot be inferred safely.
 */
export class ReservationAuditService {
  private readonly conflicts: CapacityConflictRecorder;

  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
  ) {
    this.conflicts = new CapacityConflictRecorder(repository);
  }

  /** `recordConflicts: false` keeps the audit strictly read-only (migration assessment). */
  async auditPool(
    input: { capacityPoolId?: unknown; fromDate?: unknown; toDate?: unknown },
    options: { recordConflicts?: boolean } = {},
  ): Promise<PoolAuditResult> {
    const capacityPoolId = requiredText(input.capacityPoolId, 'capacityPoolId');
    const fromDate = requiredText(input.fromDate, 'fromDate');
    const toDate = requiredText(input.toDate, 'toDate');
    if (!isCivilDateString(fromDate) || !isCivilDateString(toDate) || fromDate > toDate) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'fromDate and toDate must be an ordered YYYY-MM-DD range');
    }
    if (daysBetweenInclusive(fromDate, toDate) > this.config.maxQueryDays) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Audit range is limited to ${this.config.maxQueryDays} days`);
    }
    const buckets = [];
    for (const month of eachMonth(fromDate, toDate)) {
      buckets.push(...(await this.repository.listBuckets(capacityPoolId, month, fromDate, toDate)));
    }
    const owned = new Map<string, { held: number; sold: number; renewal: number }>();
    for (const date of eachDate(fromDate, toDate)) {
      for (const owner of await this.repository.listOwners(capacityPoolId, date)) {
        const key = bucketKey(owner);
        const entry = owned.get(key) ?? { held: 0, sold: 0, renewal: 0 };
        if (owner.status === ALLOCATION_STATUS.HELD) entry.held += owner.crewMinutes;
        else entry.sold += owner.crewMinutes;
        if (owner.status === ALLOCATION_STATUS.RENEWAL_RESERVED) entry.renewal += owner.crewMinutes;
        owned.set(key, entry);
      }
    }
    const ownedTotals = new Map(owned);
    const drift: BucketDrift[] = [];
    const now = this.clock.now().toISOString();
    for (const bucket of buckets) {
      const entry = owned.get(bucketKey(bucket)) ?? { held: 0, sold: 0, renewal: 0 };
      owned.delete(bucketKey(bucket));
      const renewal = bucket.renewalReservedMinutes ?? 0;
      if (bucket.heldMinutes === entry.held && bucket.soldMinutes === entry.sold && renewal === entry.renewal) continue;
      drift.push({
        date: bucket.date,
        crewId: bucket.crewId,
        blockId: bucket.blockId,
        bucketHeldMinutes: bucket.heldMinutes,
        ownedHeldMinutes: entry.held,
        bucketSoldMinutes: bucket.soldMinutes,
        ownedSoldMinutes: entry.sold,
        bucketRenewalReservedMinutes: renewal,
        ownedRenewalReservedMinutes: entry.renewal,
      });
    }
    for (const [key, entry] of owned) {
      const [date, crewId, blockId] = key.split('#');
      drift.push({
        date,
        crewId,
        blockId,
        bucketHeldMinutes: 0,
        ownedHeldMinutes: entry.held,
        bucketSoldMinutes: 0,
        ownedSoldMinutes: entry.sold,
        bucketRenewalReservedMinutes: 0,
        ownedRenewalReservedMinutes: entry.renewal,
      });
    }
    for (const item of options.recordConflicts === false ? [] : drift) {
      recordCapacityMetric(CAPACITY_METRIC.BALANCE_DRIFT);
      await this.conflicts.open(
        {
          capacityPoolId,
          kind: CONFLICT_KIND.RESERVATION_BALANCE_DRIFT,
          date: item.date,
          crewId: item.crewId,
          blockId: item.blockId,
          details: {
            bucketHeldMinutes: item.bucketHeldMinutes,
            ownedHeldMinutes: item.ownedHeldMinutes,
            bucketSoldMinutes: item.bucketSoldMinutes,
            ownedSoldMinutes: item.ownedSoldMinutes,
          },
        },
        now,
      );
    }
    if (drift.length > 0) logger.error({ event: 'reservation_balance_drift', capacityPoolId, buckets: drift.length });
    const consumed = buckets.filter((bucket) => bucket.heldMinutes > 0 || bucket.soldMinutes > 0);
    return {
      drift,
      bucketsChecked: buckets.length,
      consumedMinutes: consumed.reduce((sum, bucket) => sum + bucket.heldMinutes + bucket.soldMinutes, 0),
      ownedMinutes: [...ownedTotals.values()].reduce((sum, entry) => sum + entry.held + entry.sold, 0),
      consumedBucketKeys: consumed.slice(0, 10).map((bucket) => `${capacityPoolId}#${bucketKey(bucket)}`),
    };
  }

  async auditReservation(reservationId: unknown): Promise<ReservationDrift[]> {
    const id = requiredText(reservationId, 'reservationId');
    const reservation = await this.repository.getReservation(id);
    if (!reservation) throw capacityError(CAPACITY_ERROR.RESERVATION_NOT_FOUND, `Reservation ${id} not found`);
    const allocations = await this.repository.listAllocations(id);
    const sum = (status: string) =>
      allocations.filter((allocation) => allocation.status === status).reduce((total, allocation) => total + allocation.crewMinutes, 0);
    const checks: Array<[string, number, number]> = [
      ['heldMinutes', reservation.heldMinutes, sum(ALLOCATION_STATUS.HELD)],
      ['confirmedMinutes', reservation.confirmedMinutes, sum(ALLOCATION_STATUS.CONFIRMED)],
      ['renewalReservedMinutes', reservation.renewalReservedMinutes, sum(ALLOCATION_STATUS.RENEWAL_RESERVED)],
      ['releasedMinutes', reservation.releasedMinutes, sum(ALLOCATION_STATUS.RELEASED)],
    ];
    return checks
      .filter(([, recorded, owned]) => recorded !== owned)
      .map(([field, recorded, owned]) => ({ reservationId: id, field, recorded, owned }));
  }
}

let service: ReservationAuditService | undefined;

export function getReservationAuditService(): ReservationAuditService {
  service ??= new ReservationAuditService();
  return service;
}
