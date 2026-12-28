import {
  CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE,
  capacityShortfallIdempotencyKey,
  CapacityShortfallDetectedEvent,
  civilDateInTimezone,
  publishEvent,
  type CapacityShortfallDetectedPayload,
} from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { BaseError } from '@api-hub/utils';

import { ensureAvailabilityEventPlatform } from '../../events/configure-availability-event-platform';
import { eachMonth, maxDate } from '../domain/calendar';
import type { CapacityBucket } from '../domain/capacity-bucket';
import { CONFLICT_KIND } from '../domain/constants';
import type { CapacityPool } from '../domain/records';
import { ALLOCATION_STATUS } from '../domain/reservation-constants';
import type { ReservationAllocation } from '../domain/reservation-records';
import {
  ACTIVE_ALLOCATION_STATUSES,
  getCapacityReservationRepository,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import { AllocationMigrationService } from './allocation-migration.service';
import { CapacityConflictRecorder, conflictIdFor } from './capacity-conflicts';
import { CapacityGenerationService, systemClock, type Clock, type GenerationRunResult } from './capacity-generation.service';

const logger = createLogger({ service: 'availability-workforce-rebalance', redactPII: true });

const REBALANCE_REASON = 'workforceRebalance';

/** Reservations that can still change are moved before visits a customer has paid for. */
const MOVE_ORDER: Record<string, number> = {
  [ALLOCATION_STATUS.HELD]: 0,
  [ALLOCATION_STATUS.RENEWAL_RESERVED]: 1,
  [ALLOCATION_STATUS.CONFIRMED]: 2,
};

export type ShortfallPublisher = (payload: CapacityShortfallDetectedPayload) => Promise<void>;

async function publishShortfall(payload: CapacityShortfallDetectedPayload): Promise<void> {
  ensureAvailabilityEventPlatform();
  await publishEvent(CapacityShortfallDetectedEvent, payload, {
    meta: { correlationId: payload.conflictId },
    idempotencyKey: capacityShortfallIdempotencyKey(payload.conflictId, payload.detectedAt, payload.shortfallMinutes),
  });
}

export interface RebalanceResult {
  capacityPoolId: string;
  moved: number;
  shortfallDates: string[];
}

function demand(bucket: CapacityBucket): number {
  return bucket.heldMinutes + bucket.soldMinutes;
}

/** Minutes of demand on this bucket that its member can no longer work. */
function excess(bucket: CapacityBucket): number {
  return bucket.retired ? demand(bucket) : Math.max(0, demand(bucket) - bucket.sellableMinutes);
}

/**
 * Runs after workforce-based inventory is published. When a member leaves, is absent or
 * changes hours, the visits placed on that member move to colleagues of the same team, on
 * the same date and in the same window. Visits are never cancelled and never change team.
 * What the team cannot absorb is recorded as an open shortfall for operations.
 */
export class WorkforceRebalanceService {
  private readonly conflicts: CapacityConflictRecorder;
  private readonly migration: AllocationMigrationService;

  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly generation: CapacityGenerationService = new CapacityGenerationService(repository),
    private readonly clock: Clock = systemClock,
    private readonly publish: ShortfallPublisher = publishShortfall,
  ) {
    this.conflicts = new CapacityConflictRecorder(repository);
    this.migration = new AllocationMigrationService(repository, generation, clock);
  }

  /** Runs a generation job and, when it published, settles the demand it displaced. */
  async generateAndRebalance(capacityPoolId: string, revision: number, timeBudgetMs?: number): Promise<GenerationRunResult> {
    const result = await this.generation.run(capacityPoolId, revision, timeBudgetMs);
    if (result.outcome === 'ready') {
      try {
        await this.rebalance(capacityPoolId);
      } catch (error) {
        // Inventory is published and safe (affected dates are blocked); the next generation retries.
        logger.error({ event: 'workforce_rebalance_failed', capacityPoolId, revision, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return result;
  }

  async rebalance(capacityPoolId: string): Promise<RebalanceResult> {
    const result: RebalanceResult = { capacityPoolId, moved: 0, shortfallDates: [] };
    const pool = await this.repository.getPool(capacityPoolId);
    if (!pool?.workforceBased || !pool.coverageFrom || !pool.coverageThrough) return result;
    const from = maxDate(civilDateInTimezone(this.clock.now(), pool.timezone), pool.coverageFrom);
    const open = new Set(
      (await this.repository.listPoolConflicts(capacityPoolId, 200)).items
        .filter((conflict) => conflict.kind === CONFLICT_KIND.CAPACITY_SHORTFALL && conflict.status !== 'resolved')
        .map((conflict) => conflict.conflictId),
    );
    for (const month of from > pool.coverageThrough ? [] : eachMonth(from, pool.coverageThrough)) {
      const buckets = await this.repository.listBuckets(capacityPoolId, month, from, pool.coverageThrough);
      const teams = new Map<string, CapacityBucket[]>();
      for (const bucket of buckets) {
        const key = `${bucket.date}|${bucket.crewId}`;
        teams.set(key, [...(teams.get(key) ?? []), bucket]);
      }
      for (const team of teams.values()) {
        const { date, crewId } = team[0];
        const conflict = { capacityPoolId, kind: CONFLICT_KIND.CAPACITY_SHORTFALL, date, crewId };
        const conflictId = conflictIdFor(conflict);
        if (!team.some((bucket) => excess(bucket) > 0)) {
          if (open.has(conflictId)) await this.conflicts.resolve(capacityPoolId, conflict, this.clock.now().toISOString());
          continue;
        }
        result.moved += await this.moveExcess(team);
        const after = (await this.repository.listBuckets(capacityPoolId, month, date, date)).filter((bucket) => bucket.crewId === crewId);
        const shortfall = after.reduce((sum, bucket) => sum + excess(bucket), 0);
        if (shortfall === 0) {
          if (open.has(conflictId)) await this.conflicts.resolve(capacityPoolId, conflict, this.clock.now().toISOString());
          continue;
        }
        result.shortfallDates.push(date);
        await this.reportShortfall(pool, date, crewId, shortfall, after.filter((bucket) => excess(bucket) > 0));
      }
    }
    if (result.moved > 0) {
      // Clears the pending-migration flags of the teams whose demand now fits.
      await this.generation.requestGeneration(capacityPoolId, REBALANCE_REASON);
      logger.info({ event: 'workforce_rebalanced', ...result });
    }
    return result;
  }

  private async owners(bucket: CapacityBucket): Promise<ReservationAllocation[]> {
    const owners = await this.repository.listOwners(bucket.capacityPoolId, bucket.date, { crewId: bucket.crewId, blockId: bucket.blockId });
    return owners.filter((item) => ACTIVE_ALLOCATION_STATUSES.includes(item.status) && item.blockId === bucket.blockId);
  }

  private async moveExcess(team: readonly CapacityBucket[]): Promise<number> {
    let moved = 0;
    for (const bucket of team) {
      let remaining = excess(bucket);
      if (remaining === 0) continue;
      const owners = (await this.owners(bucket)).sort(
        (left, right) =>
          MOVE_ORDER[left.status] - MOVE_ORDER[right.status] ||
          right.crewMinutes - left.crewMinutes ||
          (left.reservationId < right.reservationId ? -1 : 1),
      );
      for (const owner of owners) {
        if (remaining <= 0) break;
        try {
          await this.migration.migrate({
            reservationId: owner.reservationId,
            ordinal: owner.ordinal,
            part: owner.part,
            reason: REBALANCE_REASON,
            sameCrewOnly: true,
            automatic: true,
          });
          remaining -= owner.crewMinutes;
          moved += 1;
        } catch (error) {
          // No colleague is free, or the reservation is mid-transition: it stays where it is and counts as shortfall.
          if (!(error instanceof BaseError)) throw error;
        }
      }
    }
    return moved;
  }

  private async reportShortfall(
    pool: CapacityPool,
    date: string,
    crewId: string,
    shortfallMinutes: number,
    buckets: readonly CapacityBucket[],
  ): Promise<void> {
    const now = this.clock.now().toISOString();
    const affected = new Set<string>();
    for (const bucket of buckets) {
      for (const owner of await this.owners(bucket)) affected.add(`${owner.reservationId}#${owner.ordinal}`);
    }
    const subject = { capacityPoolId: pool.capacityPoolId, kind: CONFLICT_KIND.CAPACITY_SHORTFALL, date, crewId };
    const conflictId = conflictIdFor(subject);
    const previous = await this.repository.getConflict(pool.capacityPoolId, conflictId);
    const announced = previous && previous.status !== 'resolved' ? previous.details.announcedMinutes : undefined;
    const details = { shortfallMinutes, affectedVisits: affected.size };
    const conflict = await this.conflicts.open(
      { ...subject, details: { ...details, ...(announced !== undefined ? { announcedMinutes: announced } : {}) } },
      now,
    );
    if (announced === shortfallMinutes) return;
    try {
      await this.publish({
        conflictId,
        capacityPoolId: pool.capacityPoolId,
        vendorId: pool.vendorId,
        communityId: pool.communityId,
        teamId: crewId,
        date,
        ...details,
        detectedAt: conflict.detectedAt,
      });
      await this.conflicts.open({ ...subject, details: { ...details, announcedMinutes: shortfallMinutes } }, now);
    } catch (error) {
      // The conflict stays unannounced, so the next generation publishes it again.
      logger.error({
        event: 'capacity_shortfall_publish_failed',
        eventType: CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE,
        conflictId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

let service: WorkforceRebalanceService | undefined;

export function getWorkforceRebalanceService(): WorkforceRebalanceService {
  service ??= new WorkforceRebalanceService();
  return service;
}
