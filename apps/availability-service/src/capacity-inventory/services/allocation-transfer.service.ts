import { clockMinutes } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { BLOCK_REASON } from '../domain/constants';
import { bucketKey, rebalanceDemand, type CapacityBucket } from '../domain/capacity-bucket';
import { sha256 } from '../domain/manifest';
import { ALLOCATION_STATUS, MIGRATION_STATUS, RESERVATION_STATUS } from '../domain/reservation-constants';
import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import { manifestIdForCycle } from '../domain/reservation-records';
import type { AllocationManifest, AllocationMigration, PlanCapacityReservation, ReservationAllocation } from '../domain/reservation-records';
import { getCapacityReservationRepository, type CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { requiredText } from './allocation-planning.service';
import { CapacityGenerationService, systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-allocation-transfer', redactPII: true });

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TRANSFER_REASON_PREFIX = 'transfer:';

/** Block reasons a target bucket may carry and still accept a transfer. */
const TRANSFERABLE_TARGET_REASONS: readonly string[] = [BLOCK_REASON.PENDING_ALLOCATION_MIGRATION];

export interface TransferTarget {
  crewId: string;
  blockId: string;
  date: string;
  localStartTime: string;
  localEndTime: string;
  freeMinutes: number;
}

export interface TransferTargetsResult {
  reservationId: string;
  ordinal: number;
  capacityPoolId: string;
  source: { crewId: string; blockId: string; date: string };
  date: string;
  crewMinutes: number;
  targets: TransferTarget[];
}

export interface AllocationTransferResult {
  transferId: string;
  reservationId: string;
  ordinal: number;
  fromBucket: AllocationMigration['fromBucket'];
  toBucket: AllocationMigration['toBucket'];
  crewMinutes: number;
  recordedAt: string;
  idempotent: boolean;
}

interface TransferContext {
  reservation: PlanCapacityReservation;
  allocation: ReservationAllocation;
  manifest: AllocationManifest;
  source: CapacityBucket;
}

function freeMinutes(bucket: CapacityBucket): number {
  return bucket.sellableMinutes - bucket.heldMinutes - bucket.soldMinutes;
}

function withinWindow(manifest: AllocationManifest, bucket: CapacityBucket): boolean {
  const window = manifest.visitWindow;
  if (window.allDay || !window.startTime || !window.endTime) return true;
  return clockMinutes(bucket.localStartTime) >= clockMinutes(window.startTime) && clockMinutes(bucket.localEndTime) <= clockMinutes(window.endTime);
}

function civilDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function optionalDate(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `${field} must be YYYY-MM-DD`);
  }
  return value;
}

function ordinalOf(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'ordinal must be a positive integer');
  }
  return value as number;
}

/** Commitment that counts the visit after the move. A paid visit is counted on its new date, never refused by the sales ceiling. */
function commercialOwner(allocation: ReservationAllocation, target: CapacityBucket, offeringId: string): string | undefined {
  const owners = (target.commercialLimits ?? []).filter((limit) => limit.offeringIds.includes(offeringId)).map((limit) => limit.commitmentId);
  return owners.find((id) => id === allocation.commercialCommitmentId) ?? owners[0];
}

/** Stable per caller operation so a retried transfer reuses the same ledger row. */
export function transferLedgerId(transferId: string): string {
  return `transfer-${sha256(transferId).slice(0, 32)}`;
}

/**
 * Moves one confirmed, single-part allocation to another crew and/or date of
 * the same capacity pool, inside the allocation's billing cycle. The source and
 * target bucket balances, the ownership record and an immutable ledger row are
 * written in one transaction, so the original capacity is never released before
 * the replacement is held and a retry with the same transferId is a no-op.
 * Cross-pool (and therefore cross-vendor) moves are not possible by construction.
 */
export class AllocationTransferService {
  private readonly generation: CapacityGenerationService;

  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly clock: Clock = systemClock,
    generation?: CapacityGenerationService,
  ) {
    this.generation = generation ?? new CapacityGenerationService(repository);
  }

  async listTargets(input: { reservationId?: unknown; ordinal?: unknown; targetDate?: unknown }): Promise<TransferTargetsResult> {
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const ordinal = ordinalOf(input.ordinal);
    const context = await this.load(reservationId, ordinal);
    const date = optionalDate(input.targetDate, 'targetDate') ?? context.allocation.date;
    this.assertDateAllowed(context, date);
    // Members of one workforce-based team are interchangeable lanes: offer each crew once per block interval.
    const offered = new Set<string>();
    const targets = (await this.candidates(context, date)).filter((bucket) => {
      const key = `${bucket.crewId}|${bucket.localStartTime}|${bucket.localEndTime}`;
      return offered.has(key) ? false : offered.add(key) !== undefined;
    }).map((bucket) => ({
      crewId: bucket.crewId,
      blockId: bucket.blockId,
      date: bucket.date,
      localStartTime: bucket.localStartTime,
      localEndTime: bucket.localEndTime,
      freeMinutes: freeMinutes(bucket),
    }));
    return {
      reservationId,
      ordinal,
      capacityPoolId: context.allocation.capacityPoolId,
      source: { crewId: context.allocation.crewId, blockId: context.allocation.blockId, date: context.allocation.date },
      date,
      crewMinutes: context.allocation.crewMinutes,
      targets,
    };
  }

  async transfer(input: {
    reservationId?: unknown;
    ordinal?: unknown;
    transferId?: unknown;
    targetCrewId?: unknown;
    targetDate?: unknown;
    reason?: unknown;
  }): Promise<AllocationTransferResult> {
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const ordinal = ordinalOf(input.ordinal);
    const transferId = requiredText(input.transferId, 'transferId');
    const targetCrewId = requiredText(input.targetCrewId, 'targetCrewId');
    const reason = requiredText(input.reason, 'reason', 500);
    const ledgerId = transferLedgerId(transferId);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const recorded = await this.repository.getMigration(reservationId, ledgerId);
      if (recorded) return this.replay(recorded, ordinal, transferId, targetCrewId, optionalDate(input.targetDate, 'targetDate'));

      const context = await this.load(reservationId, ordinal);
      const date = optionalDate(input.targetDate, 'targetDate') ?? context.allocation.date;
      this.assertDateAllowed(context, date);
      if (context.allocation.crewId === targetCrewId && context.allocation.date === date) {
        throw this.rejected('the allocation already uses this crew and date', CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_ALLOWED);
      }
      const target = (await this.candidates(context, date)).find((bucket) => bucket.crewId === targetCrewId);
      if (!target) throw this.rejected('the target crew has no free capacity for this visit on that date');

      const now = this.clock.now().toISOString();
      const { allocation, source } = context;
      const move = (bucket: CapacityBucket, sign: 1 | -1): CapacityBucket => ({
        ...rebalanceDemand(bucket, bucket.heldMinutes, bucket.soldMinutes + sign * allocation.crewMinutes),
        version: bucket.version + 1,
        updatedAt: now,
      });
      const ledger: AllocationMigration = {
        migrationId: ledgerId,
        reservationId,
        ordinal,
        part: allocation.part,
        status: MIGRATION_STATUS.COMPLETED,
        fromBucket: { capacityPoolId: source.capacityPoolId, date: source.date, crewId: source.crewId, blockId: source.blockId },
        toBucket: { capacityPoolId: target.capacityPoolId, date: target.date, crewId: target.crewId, blockId: target.blockId },
        crewMinutes: allocation.crewMinutes,
        allocationStatus: allocation.status,
        reason: `${TRANSFER_REASON_PREFIX}${transferId}:${reason}`,
        recordedAt: now,
      };
      const moved: ReservationAllocation = {
        ...allocation,
        crewId: target.crewId,
        blockId: target.blockId,
        date: target.date,
        serviceDate: target.date,
        expectedSupplyRevision: target.inventoryRevision,
        migrationId: ledgerId,
        commercialCommitmentId: commercialOwner(allocation, target, context.manifest.offeringId),
        version: allocation.version + 1,
        updatedAt: now,
      };
      try {
        await this.repository.transact([
          this.repository.reservationStatusCheckAction(reservationId, [RESERVATION_STATUS.CONFIRMED]),
          this.repository.bucketReplaceAction(move(source, -1), source.version),
          this.repository.bucketReplaceAction(move(target, 1), target.version),
          this.repository.allocationPutAction(moved, allocation.version),
          this.repository.migrationCreateAction(ledger),
          ...(allocation.date === target.date && allocation.commercialCommitmentId === moved.commercialCommitmentId
            ? []
            : [
                ...this.repository.commercialUsageActions([{ ...allocation, commitmentId: allocation.commercialCommitmentId }], -1, now),
                ...this.repository.commercialUsageActions([{ ...moved, commitmentId: moved.commercialCommitmentId }], 1, now),
              ]),
        ]);
      } catch (error) {
        if (error instanceof ConditionalWriteConflictError) continue;
        throw error;
      }
      recordCapacityMetric(CAPACITY_METRIC.TRANSFER_COMPLETED);
      logger.info({ event: 'allocation_transferred', reservationId, ordinal, ledgerId, crewChanged: source.crewId !== target.crewId, dateChanged: source.date !== target.date });
      if (source.retired || source.blockReasons.includes(BLOCK_REASON.SUPPLY_CONFLICT)) {
        await this.generation.requestGeneration(source.capacityPoolId, 'allocationMigrated').catch((error: unknown) =>
          logger.warn({ event: 'transfer_generation_request_failed', error: String(error) }));
      }
      return { transferId, reservationId, ordinal, fromBucket: ledger.fromBucket, toBucket: ledger.toBucket, crewMinutes: ledger.crewMinutes, recordedAt: now, idempotent: false };
    }
    throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Inventory changed concurrently; retry the transfer');
  }

  private replay(
    recorded: AllocationMigration,
    ordinal: number,
    transferId: string,
    targetCrewId: string,
    targetDate: string | undefined,
  ): AllocationTransferResult {
    const sameRequest =
      recorded.ordinal === ordinal &&
      recorded.reason.startsWith(`${TRANSFER_REASON_PREFIX}${transferId}:`) &&
      recorded.toBucket.crewId === targetCrewId &&
      (targetDate === undefined || recorded.toBucket.date === targetDate);
    if (!sameRequest) {
      throw capacityError(CAPACITY_ERROR.IDEMPOTENCY_CONFLICT, 'transferId was already used for a different transfer');
    }
    return {
      transferId,
      reservationId: recorded.reservationId,
      ordinal,
      fromBucket: recorded.fromBucket,
      toBucket: recorded.toBucket,
      crewMinutes: recorded.crewMinutes,
      recordedAt: recorded.recordedAt,
      idempotent: true,
    };
  }

  private async load(reservationId: string, ordinal: number): Promise<TransferContext> {
    const reservation = await this.repository.getReservation(reservationId);
    if (!reservation) throw capacityError(CAPACITY_ERROR.RESERVATION_NOT_FOUND, `Reservation ${reservationId} not found`);
    if (reservation.status !== RESERVATION_STATUS.CONFIRMED) {
      throw this.rejected(`reservation is ${reservation.status}`, CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_ALLOWED);
    }
    const parts = (await this.repository.listAllocations(reservationId)).filter((item) => item.ordinal === ordinal);
    if (parts.length === 0) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Allocation not found');
    if (parts.length > 1) throw this.rejected('multi-block allocations must be re-planned', CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_ALLOWED);
    const allocation = parts[0];
    if (allocation.status !== ALLOCATION_STATUS.CONFIRMED) {
      throw this.rejected(`allocation is ${allocation.status}; only paid, confirmed allocations can move`, CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_ALLOWED);
    }
    const source = await this.repository.getBucket(allocation);
    if (!source) throw capacityError(CAPACITY_ERROR.RECONCILIATION_REQUIRED, 'Source bucket is missing');
    const manifest = await this.repository.getManifest(manifestIdForCycle(reservation, allocation.billingCycle));
    if (!manifest) throw capacityError(CAPACITY_ERROR.MANIFEST_NOT_FOUND, 'Manifest is missing');
    return { reservation, allocation, manifest, source };
  }

  /** Not in the past, and inside the billing cycle that paid for this allocation. */
  private assertDateAllowed(context: TransferContext, date: string): void {
    const today = civilDate(this.clock.now(), context.manifest.timezone);
    if (date < today) throw this.rejected('the target date is in the past', CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_ALLOWED);
    const cycle = context.manifest.billingCycles.find((item) => item.billingCycle === context.allocation.billingCycle);
    if (!cycle || date < cycle.startDate || date >= cycle.endDateExclusive) {
      throw this.rejected('the target date is outside the paid billing cycle', CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_ALLOWED);
    }
  }

  private async candidates(context: TransferContext, date: string): Promise<CapacityBucket[]> {
    const { allocation, manifest, source } = context;
    const buckets = await this.repository.listBuckets(allocation.capacityPoolId, date.slice(0, 7), date, date);
    return buckets
      .filter(
        (bucket) =>
          bucketKey(bucket) !== bucketKey(source) &&
          bucket.capacityPoolId === allocation.capacityPoolId &&
          !bucket.retired &&
          bucket.blockReasons.every((reasonCode) => TRANSFERABLE_TARGET_REASONS.includes(reasonCode)) &&
          (bucket.primaryOfferingId === manifest.offeringId || bucket.supportedOfferingIds.includes(manifest.offeringId)) &&
          withinWindow(manifest, bucket) &&
          bucket.spanOutLineId === undefined &&
          freeMinutes(bucket) >= allocation.crewMinutes,
      )
      .sort((left, right) => freeMinutes(left) - freeMinutes(right) || (bucketKey(left) < bucketKey(right) ? -1 : 1));
  }

  private rejected(why: string, code: typeof CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_FEASIBLE | typeof CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_ALLOWED = CAPACITY_ERROR.ALLOCATION_TRANSFER_NOT_FEASIBLE) {
    recordCapacityMetric(CAPACITY_METRIC.TRANSFER_REJECTED);
    return capacityError(code, `Allocation cannot be transferred: ${why}`);
  }
}

let service: AllocationTransferService | undefined;

export function getAllocationTransferService(): AllocationTransferService {
  service ??= new AllocationTransferService();
  return service;
}
