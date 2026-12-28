import { clockMinutes } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { BLOCK_REASON, CONFLICT_KIND } from '../domain/constants';
import { bucketKey, rebalanceDemand, type CapacityBucket } from '../domain/capacity-bucket';
import { sha256 } from '../domain/manifest';
import { ALLOCATION_STATUS, MIGRATION_STATUS, RESERVATION_STATUS } from '../domain/reservation-constants';
import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import type { AllocationManifest, AllocationMigration, ReservationAllocation } from '../domain/reservation-records';
import {
  ACTIVE_ALLOCATION_STATUSES,
  getCapacityReservationRepository,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import { requiredText } from './allocation-planning.service';
import { CapacityConflictRecorder } from './capacity-conflicts';
import { CapacityGenerationService, systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-allocation-migration', redactPII: true });

/** Block reasons a replacement bucket may carry: the migration itself clears them. */
const MIGRATABLE_TARGET_REASONS: readonly string[] = [BLOCK_REASON.PENDING_ALLOCATION_MIGRATION];

function freeMinutes(bucket: CapacityBucket): number {
  return bucket.sellableMinutes - bucket.heldMinutes - bucket.soldMinutes;
}

function withinWindow(manifest: AllocationManifest, bucket: CapacityBucket): boolean {
  const window = manifest.visitWindow;
  if (window.allDay || !window.startTime || !window.endTime) return true;
  return (
    clockMinutes(bucket.localStartTime) >= clockMinutes(window.startTime) &&
    clockMinutes(bucket.localEndTime) <= clockMinutes(window.endTime)
  );
}

/** A member's remaining time no longer covers the visits placed on it. */
function isLaneDeficit(bucket: CapacityBucket): boolean {
  return bucket.laneId !== undefined && freeMinutes(bucket) < 0;
}

/** Simultaneous workers of one visit: separate members of one team in the same block interval. */
function isTeamVisit(parts: readonly ReservationAllocation[]): boolean {
  const interval = (blockId: string) => blockId.split('~')[0];
  return (
    parts.every((item) => item.blockId.includes('~') && !item.spanOut && item.crewId === parts[0].crewId && interval(item.blockId) === interval(parts[0].blockId)) &&
    new Set(parts.map((item) => item.blockId)).size === parts.length
  );
}

/**
 * Moves one allocation off withdrawn or conflicted supply onto replacement
 * supply of the same pool and date, in one transaction: source and target
 * bucket balances, the ownership record and an immutable audit record.
 * Single-bucket allocations move freely; one worker of a multi-worker visit moves only to
 * another member of the same team and interval. Multi-block spans need a new manifest and
 * are reported as not feasible.
 */
export class AllocationMigrationService {
  private readonly conflicts: CapacityConflictRecorder;

  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly generation: CapacityGenerationService = new CapacityGenerationService(repository),
    private readonly clock: Clock = systemClock,
  ) {
    this.conflicts = new CapacityConflictRecorder(repository);
  }

  async migrate(input: {
    reservationId?: unknown;
    ordinal?: unknown;
    part?: unknown;
    targetCrewId?: unknown;
    targetBlockId?: unknown;
    reason?: unknown;
    /** Only consider members of the team that already owns the visit. */
    sameCrewOnly?: boolean;
    /** Rebalancing moves many visits: it reports one shortfall per team and date and requests one generation itself. */
    automatic?: boolean;
  }): Promise<AllocationMigration> {
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const reason = requiredText(input.reason, 'reason', 500);
    if (!Number.isInteger(input.ordinal) || !Number.isInteger(input.part)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'ordinal and part must be integers');
    }
    const ordinal = input.ordinal as number;
    const part = input.part as number;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reservation = await this.repository.getReservation(reservationId);
      if (!reservation) throw capacityError(CAPACITY_ERROR.RESERVATION_NOT_FOUND, `Reservation ${reservationId} not found`);
      if (reservation.status !== RESERVATION_STATUS.HELD && reservation.status !== RESERVATION_STATUS.CONFIRMED) {
        throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, `Reservation is ${reservation.status}`);
      }
      const allocations = await this.repository.listAllocations(reservationId);
      const allocation = allocations.find((item) => item.ordinal === ordinal && item.part === part);
      if (!allocation || !ACTIVE_ALLOCATION_STATUSES.includes(allocation.status)) {
        throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Allocation is not active');
      }
      const parts = allocations.filter((item) => item.ordinal === ordinal && ACTIVE_ALLOCATION_STATUSES.includes(item.status));
      if (parts.length > 1 && !isTeamVisit(parts)) {
        throw await this.notFeasible(allocation, 'multi-block allocations must be re-planned', input.automatic);
      }
      const source = await this.repository.getBucket(allocation);
      if (!source) throw capacityError(CAPACITY_ERROR.RECONCILIATION_REQUIRED, 'Source bucket is missing');
      if (!source.retired && !source.blockReasons.includes(BLOCK_REASON.SUPPLY_CONFLICT) && !isLaneDeficit(source)) {
        throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Only allocations on withdrawn or conflicted supply can be migrated');
      }
      const manifest = await this.repository.getManifest(reservation.manifestId);
      if (!manifest) throw capacityError(CAPACITY_ERROR.MANIFEST_NOT_FOUND, 'Manifest is missing');

      const target = await this.chooseTarget(allocation, manifest, source, {
        crewId: input.targetCrewId,
        blockId: input.targetBlockId,
        siblings: parts.filter((item) => item.part !== part),
        sameCrewOnly: input.sameCrewOnly === true || parts.length > 1,
        automatic: input.automatic,
      });
      const migrationId = sha256([reservationId, ordinal, part, bucketKey(source), bucketKey(target)].join('|')).slice(0, 32);
      const existing = await this.repository.getMigration(reservationId, migrationId);
      if (existing) return existing;

      const now = this.clock.now().toISOString();
      const isHeld = allocation.status === ALLOCATION_STATUS.HELD;
      const renewal = allocation.status === ALLOCATION_STATUS.RENEWAL_RESERVED ? allocation.crewMinutes : 0;
      const move = (bucket: CapacityBucket, sign: 1 | -1): CapacityBucket => {
        const next = rebalanceDemand(
          bucket,
          bucket.heldMinutes + (isHeld ? sign * allocation.crewMinutes : 0),
          bucket.soldMinutes + (isHeld ? 0 : sign * allocation.crewMinutes),
        );
        return {
          ...next,
          ...(renewal ? { renewalReservedMinutes: (bucket.renewalReservedMinutes ?? 0) + sign * renewal } : {}),
          version: bucket.version + 1,
          updatedAt: now,
        };
      };
      const migration: AllocationMigration = {
        migrationId,
        reservationId,
        ordinal,
        part,
        status: MIGRATION_STATUS.COMPLETED,
        fromBucket: { capacityPoolId: source.capacityPoolId, date: source.date, crewId: source.crewId, blockId: source.blockId },
        toBucket: { capacityPoolId: target.capacityPoolId, date: target.date, crewId: target.crewId, blockId: target.blockId },
        crewMinutes: allocation.crewMinutes,
        allocationStatus: allocation.status,
        reason,
        recordedAt: now,
      };
      const moved: ReservationAllocation = {
        ...allocation,
        crewId: target.crewId,
        blockId: target.blockId,
        expectedSupplyRevision: target.inventoryRevision,
        migrationId,
        version: allocation.version + 1,
        updatedAt: now,
      };
      try {
        await this.repository.transact([
          this.repository.reservationStatusCheckAction(reservationId, [RESERVATION_STATUS.HELD, RESERVATION_STATUS.CONFIRMED]),
          this.repository.bucketReplaceAction(move(source, -1), source.version),
          this.repository.bucketReplaceAction(move(target, 1), target.version),
          this.repository.allocationPutAction(moved, allocation.version),
          this.repository.migrationCreateAction(migration),
        ]);
      } catch (error) {
        if (error instanceof ConditionalWriteConflictError) continue;
        throw error;
      }
      recordCapacityMetric(CAPACITY_METRIC.MIGRATION_COMPLETED);
      logger.info({ event: 'allocation_migrated', reservationId, ordinal, part, migrationId });
      if (input.automatic) return migration;
      const remainingOnSource = (await this.repository.getBucket(source))!;
      const cleared = remainingOnSource.heldMinutes + remainingOnSource.soldMinutes === 0;
      if (cleared || (isLaneDeficit(source) && !isLaneDeficit(remainingOnSource))) {
        // Generation recomputes the replacement block's pending-migration flag.
        await this.generation.requestGeneration(source.capacityPoolId, 'allocationMigrated');
      }
      return migration;
    }
    throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Inventory changed concurrently; retry the migration');
  }

  private async chooseTarget(
    allocation: ReservationAllocation,
    manifest: AllocationManifest,
    source: CapacityBucket,
    options: { crewId: unknown; blockId: unknown; siblings: readonly ReservationAllocation[]; sameCrewOnly: boolean; automatic?: boolean },
  ): Promise<CapacityBucket> {
    const month = allocation.date.slice(0, 7);
    const candidates = (await this.repository.listBuckets(allocation.capacityPoolId, month, allocation.date, allocation.date)).filter(
      (bucket) =>
        bucketKey(bucket) !== bucketKey(source) &&
        !bucket.retired &&
        bucket.blockReasons.every((reasonCode) => MIGRATABLE_TARGET_REASONS.includes(reasonCode)) &&
        (bucket.primaryOfferingId === manifest.offeringId || bucket.supportedOfferingIds.includes(manifest.offeringId)) &&
        withinWindow(manifest, bucket) &&
        bucket.spanOutLineId === undefined &&
        freeMinutes(bucket) >= allocation.crewMinutes &&
        (!options.sameCrewOnly || bucket.crewId === allocation.crewId) &&
        options.siblings.every(
          (sibling) => sibling.blockId !== bucket.blockId && sibling.blockId.split('~')[0] === bucket.blockId.split('~')[0],
        ),
    );
    if (options.crewId !== undefined || options.blockId !== undefined) {
      const chosen = candidates.find((bucket) => bucket.crewId === options.crewId && bucket.blockId === options.blockId);
      if (!chosen) throw await this.notFeasible(allocation, 'requested target bucket cannot take this allocation', options.automatic);
      return chosen;
    }
    candidates.sort((left, right) => {
      const leftSame = left.crewId === source.crewId ? 0 : 1;
      const rightSame = right.crewId === source.crewId ? 0 : 1;
      if (leftSame !== rightSame) return leftSame - rightSame;
      if (freeMinutes(left) !== freeMinutes(right)) return freeMinutes(left) - freeMinutes(right);
      return bucketKey(left) < bucketKey(right) ? -1 : 1;
    });
    if (!candidates[0]) throw await this.notFeasible(allocation, 'no replacement capacity on this date', options.automatic);
    return candidates[0];
  }

  private async notFeasible(allocation: ReservationAllocation, why: string, automatic?: boolean) {
    recordCapacityMetric(CAPACITY_METRIC.MIGRATION_REJECTED);
    const rejection = capacityError(CAPACITY_ERROR.ALLOCATION_MIGRATION_NOT_FEASIBLE, `Allocation cannot be migrated: ${why}`);
    if (automatic) return rejection;
    await this.conflicts
      .open(
        {
          capacityPoolId: allocation.capacityPoolId,
          kind: CONFLICT_KIND.INSUFFICIENT_REPLACEMENT_CAPACITY,
          date: allocation.date,
          crewId: allocation.crewId,
          blockId: allocation.blockId,
          details: { reservationId: allocation.reservationId, ordinal: allocation.ordinal, part: allocation.part, reason: why },
        },
        this.clock.now().toISOString(),
      )
      .catch((error) => logger.error({ event: 'migration_conflict_record_failed', error: String(error) }));
    return rejection;
  }
}

let service: AllocationMigrationService | undefined;

export function getAllocationMigrationService(): AllocationMigrationService {
  service ??= new AllocationMigrationService();
  return service;
}
