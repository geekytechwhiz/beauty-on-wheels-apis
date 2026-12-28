import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { isCivilDateString } from '../domain/calendar';
import { rebalanceDemand, type CapacityBucket } from '../domain/capacity-bucket';
import { sha256 } from '../domain/manifest';
import {
  ALLOCATION_STATUS,
  RENEWAL_OPERATION,
  RENEWAL_RELEASE_REASON,
  RESERVATION_STATUS,
  type AllocationStatus,
  type RenewalReleaseReason,
} from '../domain/reservation-constants';
import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import type { PlanCapacityReservation, RenewalOperation, ReservationAllocation } from '../domain/reservation-records';
import {
  failedIndexes,
  getCapacityReservationRepository,
  isTransactionContention,
  type BucketRef,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import type { TransactAction } from '../repositories/capacity-inventory.repository';
import { assertReservationsEnabled, requiredText } from './allocation-planning.service';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';
import { spanTokenFor, toReservationView, type ReservationView } from './capacity-reservation.service';

const logger = createLogger({ service: 'availability-capacity-renewals', redactPII: true });

const MAX_ATTEMPTS = 6;
const RENEWAL_RELEASE_REASONS: readonly RenewalReleaseReason[] = Object.values(RENEWAL_RELEASE_REASON);

function refOf(allocation: ReservationAllocation): BucketRef {
  return { capacityPoolId: allocation.capacityPoolId, date: allocation.date, crewId: allocation.crewId, blockId: allocation.blockId };
}

function keyOf(ref: BucketRef): string {
  return `${ref.capacityPoolId}|${ref.date}|${ref.crewId}|${ref.blockId}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Splits allocations into transactions of at most `maxWrites` actions
 * (1 reservation guard + one action per bucket + one per allocation). A bucket
 * appears at most once per transaction.
 */
export function renewalChunks(allocations: readonly ReservationAllocation[], maxWrites: number): ReservationAllocation[][] {
  const groups = new Map<string, ReservationAllocation[]>();
  for (const allocation of allocations) {
    const key = keyOf(refOf(allocation));
    groups.set(key, [...(groups.get(key) ?? []), allocation]);
  }
  // Worst case per allocation: its ownership record and one commercial usage counter.
  const writesOf = (items: readonly ReservationAllocation[]) =>
    items.length + items.filter((item) => item.commercialCommitmentId).length;
  const counted = allocations.some((item) => item.commercialCommitmentId);
  const perPiece = Math.max(1, Math.floor((maxWrites - 2) / (counted ? 2 : 1)));
  const chunks: ReservationAllocation[][] = [];
  let current: ReservationAllocation[] = [];
  let writes = 1;
  for (const group of groups.values()) {
    for (let index = 0; index < group.length; index += perPiece) {
      const piece = group.slice(index, index + perPiece);
      if (writes + writesOf(piece) + 1 > maxWrites && current.length > 0) {
        chunks.push(current);
        current = [];
        writes = 1;
      }
      current.push(...piece);
      writes += writesOf(piece) + 1;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function byBucket(chunk: readonly ReservationAllocation[]): ReservationAllocation[][] {
  const groups = new Map<string, ReservationAllocation[]>();
  for (const allocation of chunk) {
    const key = keyOf(refOf(allocation));
    groups.set(key, [...(groups.get(key) ?? []), allocation]);
  }
  return [...groups.values()];
}

const minutesOf = (items: readonly ReservationAllocation[]) => items.reduce((sum, item) => sum + item.crewMinutes, 0);
const renewalOf = (items: readonly ReservationAllocation[]) => items.filter((item) => item.status === ALLOCATION_STATUS.RENEWAL_RESERVED);

class GuardLostError extends Error {}

/**
 * Converts renewal-reserved capacity of a confirmed reservation: a renewal cycle
 * becomes paid (`confirmCycle`), unpaid future cycles are given back
 * (`releaseCycles`), or a cancelled plan gives back everything from a date on (`releasePlan`). Bucket held/sold/renewalReserved keep matching the sum of
 * active ownership after every transaction. One renewal operation runs per
 * reservation at a time; an interrupted one resumes when replayed.
 */
export class RenewalCapacityService {
  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
  ) {}

  private nowIso(): string {
    return this.clock.now().toISOString();
  }

  private leaseUntil(): string {
    return new Date(this.clock.now().getTime() + this.config.reservationLeaseSeconds * 1000).toISOString();
  }

  private async require(reservationId: string): Promise<PlanCapacityReservation> {
    const reservation = await this.repository.getReservation(reservationId);
    if (!reservation) throw capacityError(CAPACITY_ERROR.RESERVATION_NOT_FOUND, `Reservation ${reservationId} not found`);
    return reservation;
  }

  async confirmCycle(input: {
    reservationId?: unknown;
    billingCycle?: unknown;
    confirmationReference?: unknown;
    idempotencyKey?: unknown;
  }): Promise<ReservationView> {
    assertReservationsEnabled(this.config);
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const confirmationReference = requiredText(input.confirmationReference, 'confirmationReference');
    const keyHash = sha256(requiredText(input.idempotencyKey, 'idempotencyKey'));
    const cycle = input.billingCycle;
    if (typeof cycle !== 'number' || !Number.isInteger(cycle) || cycle < 2) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'billingCycle must be an integer renewal cycle (2 or later)');
    }
    const reservation = await this.require(reservationId);
    const done = reservation.renewalConfirmations?.[String(cycle)];
    if (done) {
      if (done.idempotencyKeyHash === keyHash && done.confirmationReference === confirmationReference) return toReservationView(reservation);
      throw capacityError(CAPACITY_ERROR.IDEMPOTENCY_CONFLICT, `Billing cycle ${cycle} is already confirmed by another request`);
    }
    if (reservation.status !== RESERVATION_STATUS.CONFIRMED) {
      throw capacityError(CAPACITY_ERROR.RESERVATION_STATE_CONFLICT, `Reservation is ${reservation.status}`, { status: reservation.status });
    }
    if (reservation.renewalReleasedFromCycle !== undefined && cycle >= reservation.renewalReleasedFromCycle) {
      throw capacityError(CAPACITY_ERROR.RENEWAL_CYCLE_RELEASED, `Billing cycle ${cycle} capacity was already given back`);
    }
    const paid = reservation.paidBillingCycles ?? [];
    const next = (paid.length ? Math.max(...paid) : 0) + 1;
    if (cycle !== next || cycle > reservation.billingCycleCount) {
      throw capacityError(
        CAPACITY_ERROR.RENEWAL_CYCLE_NOT_RESERVED,
        `Only the next unpaid billing cycle (${next}) can be confirmed; the plan has ${reservation.billingCycleCount}`,
      );
    }

    const operation = await this.begin(reservation, {
      kind: RENEWAL_OPERATION.CONFIRM_CYCLE,
      billingCycle: cycle,
      idempotencyKeyHash: keyHash,
      confirmationReference,
    });
    await this.drain(reservationId, operation, (allocation) => allocation.billingCycle === cycle, (chunk) =>
      this.applyConfirmChunk(reservationId, operation, chunk),
    );
    const result = await this.finish(reservationId, operation, (current, now) => ({
      paidBillingCycles: [...(current.paidBillingCycles ?? []), cycle].sort((left, right) => left - right),
      renewalConfirmations: {
        ...(current.renewalConfirmations ?? {}),
        [String(cycle)]: { confirmationReference, idempotencyKeyHash: keyHash, confirmedAt: now },
      },
    }));
    recordCapacityMetric(CAPACITY_METRIC.RENEWAL_CYCLE_CONFIRMED);
    logger.info({ event: 'capacity_renewal_cycle_confirmed', reservationId, billingCycle: cycle, correlationId: result.correlationId });
    return toReservationView(result);
  }

  async releaseCycles(input: {
    reservationId?: unknown;
    fromBillingCycle?: unknown;
    reason?: unknown;
    idempotencyKey?: unknown;
  }): Promise<ReservationView> {
    assertReservationsEnabled(this.config);
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const keyHash = sha256(requiredText(input.idempotencyKey, 'idempotencyKey'));
    const reason = input.reason as RenewalReleaseReason;
    if (!RENEWAL_RELEASE_REASONS.includes(reason)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `reason must be one of ${RENEWAL_RELEASE_REASONS.join(', ')}`);
    }
    const from = input.fromBillingCycle;
    if (typeof from !== 'number' || !Number.isInteger(from) || from < 2) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'fromBillingCycle must be an integer renewal cycle (2 or later)');
    }
    const reservation = await this.require(reservationId);
    if (reservation.renewalReleaseIdempotencyKeyHash === keyHash && !reservation.renewalOperation) {
      return toReservationView(reservation);
    }
    if (reservation.renewalReleasedFromCycle !== undefined && from >= reservation.renewalReleasedFromCycle && !reservation.renewalOperation) {
      return toReservationView(reservation);
    }
    if (reservation.status !== RESERVATION_STATUS.CONFIRMED) {
      throw capacityError(CAPACITY_ERROR.RESERVATION_STATE_CONFLICT, `Reservation is ${reservation.status}`, { status: reservation.status });
    }
    const paid = reservation.paidBillingCycles ?? [];
    if (paid.some((cycle) => cycle >= from)) {
      throw capacityError(CAPACITY_ERROR.RENEWAL_CYCLE_NOT_RESERVED, `Billing cycle ${from} or later is already paid and cannot be released here`);
    }

    const operation = await this.begin(reservation, {
      kind: RENEWAL_OPERATION.RELEASE_CYCLES,
      billingCycle: from,
      idempotencyKeyHash: keyHash,
      reason,
    });
    await this.drain(reservationId, operation, (allocation) => allocation.billingCycle >= from, (chunk) =>
      this.applyReleaseChunk(reservationId, operation, chunk),
    );
    const result = await this.finish(reservationId, operation, (current) => ({
      renewalReleasedFromCycle: Math.min(current.renewalReleasedFromCycle ?? from, from),
      renewalReleaseReason: reason,
      renewalReleaseIdempotencyKeyHash: keyHash,
    }));
    recordCapacityMetric(CAPACITY_METRIC.RENEWAL_CYCLES_RELEASED);
    logger.info({ event: 'capacity_renewal_cycles_released', reservationId, fromBillingCycle: from, reason, correlationId: result.correlationId });
    return toReservationView(result);
  }

  /** Cancellation: every paid and reserved visit from `fromDate` on is given back, except the ones being carried out. */
  async releasePlan(input: { reservationId?: unknown; fromDate?: unknown; keepOrdinals?: unknown; idempotencyKey?: unknown }): Promise<ReservationView> {
    assertReservationsEnabled(this.config);
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const keyHash = sha256(requiredText(input.idempotencyKey, 'idempotencyKey'));
    const fromDate = input.fromDate;
    if (typeof fromDate !== 'string' || !isCivilDateString(fromDate)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'fromDate must be YYYY-MM-DD');
    }
    const keepOrdinals = input.keepOrdinals ?? [];
    if (!Array.isArray(keepOrdinals) || keepOrdinals.some((item) => !Number.isInteger(item))) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'keepOrdinals must list visit ordinals');
    }
    const reservation = await this.require(reservationId);
    if (reservation.releasedFromDate !== undefined && !reservation.renewalOperation) return toReservationView(reservation);
    if (reservation.status !== RESERVATION_STATUS.CONFIRMED) {
      throw capacityError(CAPACITY_ERROR.RESERVATION_STATE_CONFLICT, `Reservation is ${reservation.status}`, { status: reservation.status });
    }
    const operation = await this.begin(reservation, {
      kind: RENEWAL_OPERATION.RELEASE_PLAN,
      billingCycle: Math.max(...(reservation.paidBillingCycles?.length ? reservation.paidBillingCycles : [1])) + 1,
      idempotencyKeyHash: keyHash,
      reason: RENEWAL_RELEASE_REASON.PLAN_CANCELLED,
      fromDate,
      keepOrdinals,
    });
    // A replay on a later day finishes what was started, on the original date.
    const from = operation.fromDate ?? fromDate;
    const kept = new Set(operation.keepOrdinals ?? keepOrdinals);
    await this.drain(
      reservationId,
      operation,
      (allocation) => allocation.date >= from && !kept.has(allocation.ordinal),
      (chunk) => this.applyReleaseChunk(reservationId, operation, chunk),
      [ALLOCATION_STATUS.CONFIRMED, ALLOCATION_STATUS.RENEWAL_RESERVED],
    );
    const result = await this.finish(reservationId, operation, (current) => ({
      releasedFromDate: from,
      renewalReleasedFromCycle: Math.min(current.renewalReleasedFromCycle ?? operation.billingCycle, operation.billingCycle),
      renewalReleaseReason: RENEWAL_RELEASE_REASON.PLAN_CANCELLED,
    }));
    recordCapacityMetric(CAPACITY_METRIC.PLAN_CAPACITY_RELEASED);
    logger.info({ event: 'capacity_plan_released', reservationId, fromDate: from, correlationId: result.correlationId });
    return toReservationView(result);
  }

  /**
   * Claims the reservation for one renewal operation. The same request resumes its
   * own interrupted operation; a different request waits for a live one, and may
   * take over an expired one only if it never applied a chunk.
   */
  private async begin(
    reservation: PlanCapacityReservation,
    wanted: Omit<RenewalOperation, 'startedAt'>,
  ): Promise<RenewalOperation> {
    let current = reservation;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const existing = current.renewalOperation;
      const now = this.nowIso();
      let operation: RenewalOperation;
      let appliedChunks = 0;
      if (existing && existing.idempotencyKeyHash === wanted.idempotencyKeyHash) {
        if (existing.kind !== wanted.kind || existing.billingCycle !== wanted.billingCycle) {
          throw capacityError(CAPACITY_ERROR.IDEMPOTENCY_CONFLICT, 'Idempotency key was used for a different renewal operation');
        }
        operation = existing;
        appliedChunks = current.renewalAppliedChunks ?? 0;
      } else if (existing && ((current.renewalLeaseExpiresAt ?? '') > now || (current.renewalAppliedChunks ?? 0) > 0)) {
        throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Another renewal operation is in progress for this reservation', {
          pendingOperation: existing.kind,
          billingCycle: existing.billingCycle,
          resumableByReplay: true,
        });
      } else {
        operation = { ...wanted, startedAt: now };
      }
      const next: PlanCapacityReservation = {
        ...current,
        renewalOperation: operation,
        renewalOperationKeyHash: operation.idempotencyKeyHash,
        renewalLeaseExpiresAt: this.leaseUntil(),
        renewalAppliedChunks: appliedChunks,
        version: current.version + 1,
        updatedAt: now,
      };
      try {
        await this.repository.transact([this.repository.reservationPutAction(next, current.version)]);
        return operation;
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
        current = await this.require(reservation.reservationId);
        if (current.status !== RESERVATION_STATUS.CONFIRMED) {
          throw capacityError(CAPACITY_ERROR.RESERVATION_STATE_CONFLICT, `Reservation is ${current.status}`);
        }
      }
    }
    throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Reservation is changing; retry the renewal operation');
  }

  private async drain(
    reservationId: string,
    operation: RenewalOperation,
    select: (allocation: ReservationAllocation) => boolean,
    apply: (chunk: ReservationAllocation[]) => Promise<void>,
    statuses: readonly AllocationStatus[] = [ALLOCATION_STATUS.RENEWAL_RESERVED],
  ): Promise<void> {
    for (let pass = 0; pass < MAX_ATTEMPTS; pass += 1) {
      const pending = (await this.repository.listAllocations(reservationId)).filter(
        (allocation) => statuses.includes(allocation.status) && select(allocation),
      );
      if (pending.length === 0) return;
      let raced = false;
      for (const chunk of renewalChunks(pending, this.config.reservationChunkMaxWrites)) {
        try {
          await apply(chunk);
        } catch (error) {
          if (error instanceof GuardLostError) {
            throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Renewal operation lost ownership of the reservation', {
              billingCycle: operation.billingCycle,
            });
          }
          if (error instanceof ConditionalWriteConflictError || isTransactionContention(error)) {
            raced = true;
            await sleep(20 * 2 ** pass);
            break;
          }
          throw error;
        }
      }
      if (!raced) continue;
    }
    throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Renewal allocations are changing concurrently; replay the request');
  }

  private async applyConfirmChunk(reservationId: string, operation: RenewalOperation, chunk: readonly ReservationAllocation[]): Promise<void> {
    const now = this.nowIso();
    const minutes = minutesOf(chunk);
    const groups = byBucket(chunk);
    const actions: TransactAction[] = [
      this.repository.renewalChunkGuardAction(
        reservationId,
        operation.idempotencyKeyHash,
        {
          renewalReservedMinutes: -minutes,
          renewalReservedAllocations: -chunk.length,
          confirmedMinutes: minutes,
          confirmedAllocations: chunk.length,
        },
        this.leaseUntil(),
        now,
      ),
      ...groups.map((group) => this.repository.bucketRenewalConfirmAction(refOf(group[0]), minutesOf(group), now)),
      ...chunk.map((allocation) =>
        this.repository.allocationPutAction(
          { ...allocation, status: ALLOCATION_STATUS.CONFIRMED, version: allocation.version + 1, updatedAt: now },
          allocation.version,
        ),
      ),
    ];
    await this.transact(actions, groups.length, reservationId);
  }

  private async applyReleaseChunk(reservationId: string, operation: RenewalOperation, chunk: readonly ReservationAllocation[]): Promise<void> {
    const groups = byBucket(chunk);
    for (let attempt = 0; ; attempt += 1) {
      const now = this.nowIso();
      const buckets = new Map(
        (await this.repository.batchGetBuckets(groups.map((group) => refOf(group[0])))).map((bucket) => [keyOf(bucket), bucket]),
      );
      const minutes = minutesOf(chunk);
      const renewal = renewalOf(chunk);
      const renewalMinutes = minutesOf(renewal);
      const bucketActions = groups.map((group) => {
        const bucket = buckets.get(keyOf(refOf(group[0])));
        const release = minutesOf(group);
        const renewalShare = minutesOf(renewalOf(group));
        if (!bucket || bucket.soldMinutes < release || (bucket.renewalReservedMinutes ?? 0) < renewalShare) {
          recordCapacityMetric(CAPACITY_METRIC.BALANCE_DRIFT);
          throw capacityError(CAPACITY_ERROR.RECONCILIATION_REQUIRED, 'Bucket renewal minutes are lower than the reservation owns', {
            reservationId,
          });
        }
        const next: CapacityBucket = {
          ...rebalanceDemand(bucket, bucket.heldMinutes, bucket.soldMinutes - release),
          renewalReservedMinutes: (bucket.renewalReservedMinutes ?? 0) - renewalShare,
          version: bucket.version + 1,
          updatedAt: now,
        };
        // A released visit that ran into the next block must free that boundary too.
        if (group.some((item) => item.spanOut && spanTokenFor(reservationId, item.ordinal) === next.spanOutLineId)) delete next.spanOutLineId;
        return this.repository.bucketReplaceAction(next, bucket.version);
      });
      const actions: TransactAction[] = [
        this.repository.renewalChunkGuardAction(
          reservationId,
          operation.idempotencyKeyHash,
          {
            renewalReservedMinutes: -renewalMinutes,
            renewalReservedAllocations: -renewal.length,
            confirmedMinutes: renewalMinutes - minutes,
            confirmedAllocations: renewal.length - chunk.length,
            releasedMinutes: minutes,
            releasedAllocations: chunk.length,
          },
          this.leaseUntil(),
          now,
        ),
        ...bucketActions,
        ...chunk.map((allocation) =>
          this.repository.allocationPutAction(
            { ...allocation, status: ALLOCATION_STATUS.RELEASED, version: allocation.version + 1, updatedAt: now },
            allocation.version,
          ),
        ),
        ...this.repository.commercialUsageActions(
          chunk.map((allocation) => ({ ...allocation, commitmentId: allocation.commercialCommitmentId })),
          -1,
          now,
        ),
      ];
      try {
        await this.repository.transact(actions);
        return;
      } catch (error) {
        const bucketsOnly =
          isTransactionContention(error) ||
          (error instanceof ConditionalWriteConflictError &&
            failedIndexes(error).length > 0 &&
            failedIndexes(error).every((index) => index >= 1 && index < 1 + groups.length));
        if (bucketsOnly && attempt < MAX_ATTEMPTS) {
          await sleep(20 * 2 ** attempt + Math.floor(Math.random() * 20));
          continue;
        }
        if (error instanceof ConditionalWriteConflictError && failedIndexes(error).includes(0)) throw new GuardLostError();
        throw error;
      }
    }
  }

  private async transact(actions: TransactAction[], bucketCount: number, reservationId: string): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.repository.transact(actions);
        return;
      } catch (error) {
        if (isTransactionContention(error) && attempt < MAX_ATTEMPTS) {
          await sleep(20 * 2 ** attempt + Math.floor(Math.random() * 20));
          continue;
        }
        if (error instanceof ConditionalWriteConflictError) {
          const failed = failedIndexes(error);
          if (failed.includes(0)) throw new GuardLostError();
          if (failed.some((index) => index >= 1 && index < 1 + bucketCount)) {
            recordCapacityMetric(CAPACITY_METRIC.BALANCE_DRIFT);
            throw capacityError(CAPACITY_ERROR.RECONCILIATION_REQUIRED, 'Bucket renewal minutes are lower than the reservation owns', {
              reservationId,
            });
          }
        }
        throw error;
      }
    }
  }

  private async finish(
    reservationId: string,
    operation: RenewalOperation,
    outcome: (current: PlanCapacityReservation, now: string) => Partial<PlanCapacityReservation>,
  ): Promise<PlanCapacityReservation> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const current = await this.require(reservationId);
      if (current.renewalOperation?.idempotencyKeyHash !== operation.idempotencyKeyHash) {
        throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Renewal operation lost ownership of the reservation');
      }
      const now = this.nowIso();
      const next: PlanCapacityReservation = { ...current, ...outcome(current, now), version: current.version + 1, updatedAt: now };
      delete next.renewalOperation;
      delete next.renewalOperationKeyHash;
      delete next.renewalLeaseExpiresAt;
      delete next.renewalAppliedChunks;
      try {
        await this.repository.transact([this.repository.reservationPutAction(next, current.version)]);
        return next;
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Reservation is changing; replay the renewal operation');
  }
}

let service: RenewalCapacityService | undefined;

export function getRenewalCapacityService(): RenewalCapacityService {
  service ??= new RenewalCapacityService();
  return service;
}
