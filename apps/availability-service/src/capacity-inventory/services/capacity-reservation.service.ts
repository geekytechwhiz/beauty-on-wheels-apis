import { randomUUID } from 'node:crypto';

import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { BLOCK_REASON, BUCKET_STATUS, INVENTORY_MODE } from '../domain/constants';
import { rebalanceDemand, type CapacityBucket } from '../domain/capacity-bucket';
import { checksumOf, manifestChecksum, partitionChunks, sha256 } from '../domain/manifest';
import {
  ALLOCATION_STATUS,
  CALLER_RELEASE_REASONS,
  IN_PROGRESS_RESERVATION_STATUSES,
  PAYMENT_ASSOCIATION,
  PAYMENT_DISPOSITION,
  RELEASE_REASON,
  RESERVATION_EXECUTION_MODE,
  RESERVATION_SCHEMA_VERSION,
  RESERVATION_STATUS,
  WORKFLOW_OPERATION,
  canTransition,
  type PaymentAssociation,
  type PaymentDisposition,
  type ReleaseReason,
  type ReservationStatus,
  type WorkflowOperation,
} from '../domain/reservation-constants';
import { CAPACITY_ERROR, CapacityReservationError, capacityError, type CapacityErrorCode } from '../domain/reservation-errors';
import type {
  AllocationManifestLine,
  PlanCapacityReservation,
  ReservationAllocation,
} from '../domain/reservation-records';
import {
  failedIndexes,
  getCapacityReservationRepository,
  isTransactionContention,
  type BucketRef,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import type { Page, TransactAction } from '../repositories/capacity-inventory.repository';
import { paymentDispositionProviderFromEnv } from '../integrations/payment-disposition.client';
import { IDEMPOTENCY_SCOPE, assertReservationsEnabled, optionalText, requiredText } from './allocation-planning.service';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-capacity-reservations', redactPII: true });

/**
 * Verified payment state for a payment attempt. Availability never infers payment
 * success; Phase 4 wires this to the payment owner. Until then every checkout hold
 * reports `unknown` and is therefore never auto-released by expiry.
 */
export interface PaymentDispositionProvider {
  getDisposition(paymentAttemptId: string, correlationId?: string): Promise<PaymentDisposition>;
}

export const unverifiedPaymentDispositions: PaymentDispositionProvider = {
  getDisposition: async () => PAYMENT_DISPOSITION.UNKNOWN,
};

const RELEASABLE_DISPOSITIONS: readonly PaymentDisposition[] = [
  PAYMENT_DISPOSITION.NO_PAYMENT_INITIATED,
  PAYMENT_DISPOSITION.FAILED,
];

const MAX_CONTENTION_RETRIES = 6;
const EXPIRY_RECHECK_MS = 5 * 60_000;

export type ReservationView = Omit<PlanCapacityReservation, 'leaseToken' | 'requestChecksum'>;

export function toReservationView(reservation: PlanCapacityReservation): ReservationView {
  const view: Partial<PlanCapacityReservation> = { ...reservation };
  delete view.leaseToken;
  delete view.requestChecksum;
  return view as ReservationView;
}

export function assertPoolAcceptsHolds(pool: Awaited<ReturnType<CapacityReservationRepository['getPool']>>, capacityPoolId: string, nowIso: string): void {
  if (!pool) throw capacityError(CAPACITY_ERROR.INVENTORY_NOT_READY, `Pool ${capacityPoolId} not found`);
  if (pool.inventoryMode !== INVENTORY_MODE.SHADOW) {
    throw capacityError(CAPACITY_ERROR.INVENTORY_NOT_READY, 'Reservations run only against shadow inventory in this phase');
  }
  if (pool.activeInventoryRevision === 0) throw capacityError(CAPACITY_ERROR.INVENTORY_NOT_READY, 'Pool has no published inventory');
  if (pool.activeInventoryRevision !== pool.desiredInventoryRevision) {
    throw capacityError(CAPACITY_ERROR.INVENTORY_GENERATION_IN_PROGRESS, 'Pool inventory is being regenerated');
  }
  if (pool.supplyFenceId && pool.supplyFenceExpiresAt && pool.supplyFenceExpiresAt >= nowIso) {
    throw capacityError(CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS, 'A supply change is in progress for this pool');
  }
}

class LeaseLostError extends Error {}

/** A permanent hold rejection discovered inside a chunk transaction. */
class HoldRejectedError extends Error {
  constructor(
    readonly code: CapacityErrorCode,
    message: string,
  ) {
    super(message);
  }
}

class BalanceDriftError extends Error {}

interface WorkItem {
  ordinal: number;
  part: number;
  ref: BucketRef;
  minutes: number;
  spanOutToken?: string;
  expectedSupplyRevision: number;
  allocation?: ReservationAllocation;
  line?: AllocationManifestLine;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bucketId(ref: BucketRef): string {
  return `${ref.capacityPoolId}#${ref.date}#${ref.crewId}#${ref.blockId}`;
}

function groupByBucket(items: readonly WorkItem[]): Map<string, WorkItem[]> {
  const groups = new Map<string, WorkItem[]>();
  for (const item of items) {
    const key = bucketId(item.ref);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

/** Commercial count used by this item: from its manifest line before a hold, from its ownership record afterwards. */
function commercialOf(item: WorkItem): { commitmentId: string; maxVisitsPerDay?: number } | undefined {
  if (item.line) return item.line.bucketAllocations[item.part].commercial;
  const commitmentId = item.allocation?.commercialCommitmentId;
  return commitmentId ? { commitmentId } : undefined;
}

function commercialVisits(items: readonly WorkItem[]) {
  return items.map((item) => ({ capacityPoolId: item.ref.capacityPoolId, date: item.ref.date, ...commercialOf(item) }));
}

export function spanTokenFor(reservationId: string, ordinal: number): string {
  return `${reservationId}#${ordinal}`;
}

/**
 * Transactional sold-capacity reservations (hold → confirm | release | expire).
 *
 * Every inventory change is one DynamoDB transaction that also writes the
 * ownership records, a chunk checkpoint and the reservation progress guard
 * (status + lease), so bucket balances always equal the sum of active
 * ownership and any interrupted workflow can be resumed or compensated from
 * durable state alone.
 */
export class CapacityReservationService {
  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    private readonly payments: PaymentDispositionProvider = unverifiedPaymentDispositions,
    private readonly newId: () => string = randomUUID,
  ) {}

  private nowIso(): string {
    return this.clock.now().toISOString();
  }

  private after(seconds: number): string {
    return new Date(this.clock.now().getTime() + seconds * 1000).toISOString();
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  async get(reservationId: unknown): Promise<ReservationView> {
    return toReservationView(await this.require(requiredText(reservationId, 'reservationId')));
  }

  async getByPaymentAttempt(paymentAttemptId: unknown): Promise<ReservationView> {
    const attemptId = requiredText(paymentAttemptId, 'paymentAttemptId');
    const reservationId = await this.repository.getReservationIdForAttempt(attemptId);
    if (!reservationId) throw capacityError(CAPACITY_ERROR.RESERVATION_NOT_FOUND, `No reservation for payment attempt ${attemptId}`);
    return this.get(reservationId);
  }

  async listForPlan(planId: unknown, limit = 20, cursor?: string): Promise<Page<ReservationView>> {
    const id = requiredText(planId, 'planId');
    const page = await this.repository.listReservationIdsForPlan(id, Math.min(Math.max(1, limit), 50), cursor);
    const items: ReservationView[] = [];
    for (const reservationId of page.items) {
      const reservation = await this.repository.getReservation(reservationId);
      if (reservation) items.push(toReservationView(reservation));
    }
    return { items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
  }

  async listAllocations(reservationId: unknown): Promise<ReservationAllocation[]> {
    const id = requiredText(reservationId, 'reservationId');
    await this.require(id);
    return this.repository.listAllocations(id);
  }

  private async require(reservationId: string): Promise<PlanCapacityReservation> {
    const reservation = await this.repository.getReservation(reservationId);
    if (!reservation) throw capacityError(CAPACITY_ERROR.RESERVATION_NOT_FOUND, `Reservation ${reservationId} not found`);
    return reservation;
  }

  // ---------------------------------------------------------------------------
  // Hold
  // ---------------------------------------------------------------------------

  async hold(input: {
    manifestId?: unknown;
    manifestChecksum?: unknown;
    planId?: unknown;
    customerId?: unknown;
    paymentAttemptId?: unknown;
    paymentAssociation?: unknown;
    idempotencyKey?: unknown;
    correlationId?: unknown;
  }): Promise<ReservationView> {
    assertReservationsEnabled(this.config);
    const request = {
      manifestId: requiredText(input.manifestId, 'manifestId'),
      manifestChecksum: requiredText(input.manifestChecksum, 'manifestChecksum'),
      planId: requiredText(input.planId, 'planId'),
      customerId: requiredText(input.customerId, 'customerId'),
      paymentAttemptId: requiredText(input.paymentAttemptId, 'paymentAttemptId'),
      paymentAssociation: input.paymentAssociation as PaymentAssociation,
    };
    if (!(Object.values(PAYMENT_ASSOCIATION) as unknown[]).includes(request.paymentAssociation)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'paymentAssociation must be "none" or "checkout"');
    }
    const keyHash = sha256(requiredText(input.idempotencyKey, 'idempotencyKey'));
    const correlationId = optionalText(input.correlationId, 'correlationId') ?? this.newId();
    const requestChecksum = checksumOf(request);

    const replay = await this.replayHold(keyHash, requestChecksum, request.paymentAttemptId);
    if (replay) return replay;

    const manifest = await this.repository.getManifest(request.manifestId);
    if (!manifest) throw capacityError(CAPACITY_ERROR.MANIFEST_NOT_FOUND, `Manifest ${request.manifestId} not found`);
    if (manifest.checksum !== request.manifestChecksum) {
      throw capacityError(CAPACITY_ERROR.MANIFEST_CHECKSUM_MISMATCH, 'Manifest checksum does not match');
    }
    if (manifest.planId !== request.planId || manifest.customerId !== request.customerId) {
      throw capacityError(CAPACITY_ERROR.MANIFEST_INVALID, 'Manifest belongs to a different plan or customer');
    }
    const lines = await this.repository.listManifestLines(manifest.manifestId);
    const { checksum: storedChecksum, ...header } = manifest;
    if (lines.length !== manifest.lineCount || manifestChecksum(header, lines) !== storedChecksum) {
      throw capacityError(CAPACITY_ERROR.MANIFEST_INVALID, 'Manifest content does not match its checksum');
    }
    const work = this.holdWork(manifest.manifestId, lines);
    const chunks = partitionChunks(
      work.map((item) => ({ ordinal: item.ordinal, part: item.part, ...item.ref, commercial: commercialOf(item) !== undefined })),
      this.config.reservationChunkMaxWrites,
    );
    if (!chunks) throw capacityError(CAPACITY_ERROR.MANIFEST_INVALID, 'Manifest has a bucket group too large for one transaction');

    const pool = await this.repository.getPool(manifest.capacityPoolId);
    assertPoolAcceptsHolds(pool, manifest.capacityPoolId, this.nowIso());
    const activation = await this.activationFor(manifest.capacityPoolId);

    const now = this.nowIso();
    const reservation: PlanCapacityReservation = {
      reservationId: this.newId(),
      schemaVersion: RESERVATION_SCHEMA_VERSION,
      executionMode: this.config.reservationMode,
      ...activation,
      manifestId: manifest.manifestId,
      manifestVersion: manifest.manifestVersion,
      manifestChecksum: manifest.checksum,
      planId: manifest.planId,
      customerId: manifest.customerId,
      paymentAttemptId: request.paymentAttemptId,
      paymentAssociation: request.paymentAssociation,
      requestChecksum,
      correlationId,
      communityId: manifest.communityId,
      vendorId: manifest.vendorId,
      capacityPoolId: manifest.capacityPoolId,
      sourceInventoryRevision: manifest.sourceInventoryRevision,
      status: RESERVATION_STATUS.HOLDING,
      expectedOccurrences: lines.length,
      expectedAllocations: work.length,
      requiredCrewMinutes: work.reduce((sum, item) => sum + item.minutes, 0),
      billingCycleCount: manifest.billingCycleCount,
      chunkCount: new Set(chunks.values()).size,
      appliedChunks: 0,
      workflowOperation: WORKFLOW_OPERATION.HOLD,
      operationId: this.newId(),
      leaseToken: this.newId(),
      leaseExpiresAt: this.after(this.config.reservationLeaseSeconds),
      workflowDeadlineAt: this.after(this.config.reservationWorkflowDeadlineSeconds),
      heldMinutes: 0,
      confirmedMinutes: 0,
      renewalReservedMinutes: 0,
      releasedMinutes: 0,
      heldAllocations: 0,
      confirmedAllocations: 0,
      renewalReservedAllocations: 0,
      releasedAllocations: 0,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.repository.createReservation(reservation, {
        scope: IDEMPOTENCY_SCOPE.HOLD,
        keyHash,
        requestChecksum,
        resourceId: reservation.reservationId,
        createdAt: now,
      });
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      const raced = await this.replayHold(keyHash, requestChecksum, request.paymentAttemptId);
      if (raced) return raced;
      throw error;
    }
    recordCapacityMetric(CAPACITY_METRIC.HOLD_STARTED);
    const startedAt = this.clock.now().getTime();
    const result = await this.runHold(reservation, lines);
    recordCapacityMetric(CAPACITY_METRIC.HOLD_DURATION, this.clock.now().getTime() - startedAt, 'Milliseconds');
    return this.reportOutcome(result);
  }

  private async replayHold(keyHash: string, requestChecksum: string, paymentAttemptId: string): Promise<ReservationView | null> {
    const existing = await this.repository.getIdempotency(IDEMPOTENCY_SCOPE.HOLD, keyHash);
    if (existing) {
      if (existing.requestChecksum !== requestChecksum) {
        throw capacityError(CAPACITY_ERROR.IDEMPOTENCY_CONFLICT, 'Idempotency key was used with a different hold request');
      }
      return this.reportOutcome(await this.require(existing.resourceId));
    }
    const attemptReservationId = await this.repository.getReservationIdForAttempt(paymentAttemptId);
    if (attemptReservationId) {
      throw capacityError(
        CAPACITY_ERROR.PAYMENT_ATTEMPT_ALREADY_RESERVED,
        'This payment attempt already has a capacity reservation',
        { reservationId: attemptReservationId },
      );
    }
    return null;
  }

  /** Failed holds surface as the same structured error on first call and on replay. */
  private reportOutcome(reservation: PlanCapacityReservation): ReservationView {
    if (reservation.status === RESERVATION_STATUS.FAILED) {
      const code = (Object.values(CAPACITY_ERROR) as string[]).includes(reservation.failureCode ?? '')
        ? (reservation.failureCode as CapacityErrorCode)
        : CAPACITY_ERROR.RESERVATION_FAILED;
      throw capacityError(code, reservation.failureReason ?? 'Capacity hold failed', { reservationId: reservation.reservationId });
    }
    return toReservationView(reservation);
  }

  /**
   * Enrolled pools follow their activation scope: holds need V2 to own sales at
   * a pinned activation version, re-checked inside every chunk. Unenrolled pools
   * are only holdable in non-production shadow testing.
   */
  private async activationFor(capacityPoolId: string): Promise<{ activationScopeId?: string; activationVersion?: number }> {
    const fence = await this.repository.getPoolFence(capacityPoolId);
    if (!fence) {
      if (this.config.reservationMode === RESERVATION_EXECUTION_MODE.SCOPED) {
        recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_ROUTING_REJECTED);
        throw capacityError(CAPACITY_ERROR.CAPACITY_SALES_CLOSED, 'Pool is not enrolled in an authoritative activation scope');
      }
      return {};
    }
    if (!fence.salesOpen) {
      recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_ROUTING_REJECTED);
      throw capacityError(CAPACITY_ERROR.CAPACITY_SALES_CLOSED, `V2 sales are closed for this pool (scope state ${fence.state})`, {
        scopeId: fence.scopeId,
        state: fence.state,
      });
    }
    return { activationScopeId: fence.scopeId, activationVersion: fence.activationVersion };
  }

  private holdWork(manifestId: string, lines: readonly AllocationManifestLine[]): WorkItem[] {
    void manifestId;
    return lines.flatMap((line) =>
      line.bucketAllocations.map((allocation, part) => ({
        ordinal: line.ordinal,
        part,
        ref: { capacityPoolId: allocation.capacityPoolId, date: allocation.date, crewId: allocation.crewId, blockId: allocation.blockId },
        minutes: allocation.crewMinutes,
        expectedSupplyRevision: allocation.expectedSupplyRevision,
        line,
      })),
    );
  }

  private async runHold(reservation: PlanCapacityReservation, lines: readonly AllocationManifestLine[]): Promise<PlanCapacityReservation> {
    const all = this.holdWork(reservation.manifestId, lines).map((item) => ({
      ...item,
      ...(item.line!.bucketAllocations[item.part].spanOut ? { spanOutToken: spanTokenFor(reservation.reservationId, item.ordinal) } : {}),
    }));
    try {
      const owned = new Set(
        (await this.repository.listAllocations(reservation.reservationId)).map((allocation) => `${allocation.ordinal}#${allocation.part}`),
      );
      const remaining = all.filter((item) => !owned.has(`${item.ordinal}#${item.part}`));
      let applied = reservation.appliedChunks;
      for (const chunk of this.chunksOf(remaining)) {
        if (this.nowIso() > reservation.workflowDeadlineAt) {
          throw new HoldRejectedError(CAPACITY_ERROR.RESERVATION_FAILED, 'Hold workflow exceeded its deadline');
        }
        await this.applyHoldChunk(reservation, chunk, applied);
        applied += 1;
      }
      return await this.completeHold(reservation);
    } catch (error) {
      if (error instanceof HoldRejectedError) {
        recordCapacityMetric(CAPACITY_METRIC.HOLD_REJECTED);
        return this.compensate(reservation, error.code, error.message);
      }
      if (error instanceof LeaseLostError) {
        return this.require(reservation.reservationId);
      }
      throw error;
    }
  }

  private chunksOf(items: readonly WorkItem[]): WorkItem[][] {
    const partition = partitionChunks(
      items.map((item) => ({ ordinal: item.ordinal, part: item.part, ...item.ref, commercial: commercialOf(item) !== undefined })),
      this.config.reservationChunkMaxWrites,
    );
    if (!partition) throw new BalanceDriftError('bucket group exceeds the transaction size');
    const chunks = new Map<number, WorkItem[]>();
    for (const item of items) {
      const index = partition.get(`${item.ordinal}#${item.part}`)!;
      chunks.set(index, [...(chunks.get(index) ?? []), item]);
    }
    return [...chunks.entries()].sort(([left], [right]) => left - right).map(([, chunk]) => chunk);
  }

  private async applyHoldChunk(reservation: PlanCapacityReservation, chunk: readonly WorkItem[], chunkIndex: number): Promise<void> {
    const now = this.nowIso();
    const groups = [...groupByBucket(chunk).values()];
    const minutes = chunk.reduce((sum, item) => sum + item.minutes, 0);
    const actions: TransactAction[] = [
      this.guard(reservation, { heldMinutes: minutes, heldAllocations: chunk.length }, now),
      this.repository.poolHoldGuardAction(reservation.capacityPoolId, now),
      this.repository.chunkCreateAction({
        reservationId: reservation.reservationId,
        workflowOperation: WORKFLOW_OPERATION.HOLD,
        operationId: reservation.operationId!,
        chunkIndex,
        allocations: chunk.length,
        crewMinutes: minutes,
        appliedAt: now,
      }),
      this.repository.poolActivationGuardAction(reservation.capacityPoolId, {
        requireAuthoritative: reservation.activationScopeId !== undefined,
        activationVersion: reservation.activationVersion,
      }),
    ];
    const bucketStart = actions.length;
    for (const group of groups) {
      const spanOut = group.find((item) => item.spanOutToken)?.spanOutToken;
      actions.push(
        this.repository.bucketHoldAction(
          group[0].ref,
          group.reduce((sum, item) => sum + item.minutes, 0),
          group[0].expectedSupplyRevision,
          spanOut,
          now,
        ),
      );
    }
    for (const item of chunk) {
      const line = item.line!;
      actions.push(
        this.repository.allocationCreateAction({
          reservationId: reservation.reservationId,
          ordinal: item.ordinal,
          part: item.part,
          allocationLineId: line.allocationLineId,
          occurrenceId: line.occurrenceId,
          billingCycle: line.billingCycle,
          serviceId: line.serviceId,
          serviceDate: line.serviceDate,
          capacityPoolId: item.ref.capacityPoolId,
          date: item.ref.date,
          crewId: item.ref.crewId,
          blockId: item.ref.blockId,
          crewMinutes: item.minutes,
          expectedSupplyRevision: item.expectedSupplyRevision,
          spanOut: Boolean(item.spanOutToken),
          ...(commercialOf(item) ? { commercialCommitmentId: commercialOf(item)!.commitmentId } : {}),
          chunkIndex,
          status: ALLOCATION_STATUS.HELD,
          version: 1,
          updatedAt: now,
        }),
      );
    }
    const commercialStart = actions.length;
    actions.push(...this.repository.commercialUsageActions(commercialVisits(chunk), 1, now));

    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.repository.transact(actions);
        return;
      } catch (error) {
        if (isTransactionContention(error) && attempt < MAX_CONTENTION_RETRIES) {
          recordCapacityMetric(CAPACITY_METRIC.HOLD_CONTENTION);
          await sleep(20 * 2 ** attempt + Math.floor(Math.random() * 20));
          continue;
        }
        if (isTransactionContention(error)) {
          throw new HoldRejectedError(CAPACITY_ERROR.INVENTORY_REVISION_CHANGED, 'Inventory is under heavy contention; retry the hold');
        }
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
        const failed = failedIndexes(error);
        if (failed.includes(0) || failed.includes(2)) throw new LeaseLostError();
        if (failed.includes(1)) throw await this.poolRejection(reservation.capacityPoolId);
        if (failed.includes(3)) {
          recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_ROUTING_REJECTED);
          throw new HoldRejectedError(CAPACITY_ERROR.CAPACITY_SALES_CLOSED, 'Activation state changed during the hold');
        }
        const bucketIndex = failed.find((index) => index >= bucketStart && index < bucketStart + groups.length);
        if (bucketIndex !== undefined) throw await this.bucketRejection(groups[bucketIndex - bucketStart]);
        if (failed.some((index) => index >= commercialStart)) {
          throw new HoldRejectedError(CAPACITY_ERROR.CAPACITY_UNAVAILABLE, 'The commitment has reached its daily visit limit');
        }
        throw new HoldRejectedError(CAPACITY_ERROR.RESERVATION_STATE_CONFLICT, 'Allocation ownership already exists');
      }
    }
  }

  private async poolRejection(capacityPoolId: string): Promise<HoldRejectedError> {
    const pool = await this.repository.getPool(capacityPoolId);
    try {
      assertPoolAcceptsHolds(pool, capacityPoolId, this.nowIso());
    } catch (error) {
      if (error instanceof CapacityReservationError) return new HoldRejectedError(error.reservationCode, error.message);
    }
    return new HoldRejectedError(CAPACITY_ERROR.INVENTORY_REVISION_CHANGED, 'Pool changed during the hold');
  }

  private async bucketRejection(group: readonly WorkItem[]): Promise<HoldRejectedError> {
    const bucket = await this.repository.getBucket(group[0].ref);
    const need = group.reduce((sum, item) => sum + item.minutes, 0);
    if (!bucket || bucket.inventoryRevision !== group[0].expectedSupplyRevision) {
      return new HoldRejectedError(CAPACITY_ERROR.INVENTORY_REVISION_CHANGED, 'Bucket supply changed since the manifest was prepared');
    }
    if (bucket.blockReasons.includes(BLOCK_REASON.SUPPLY_CONFLICT)) {
      return new HoldRejectedError(CAPACITY_ERROR.SUPPLY_CONFLICT, 'Bucket is blocked by a supply conflict');
    }
    if (bucket.status === BUCKET_STATUS.SALES_BLOCKED) {
      return new HoldRejectedError(CAPACITY_ERROR.SALES_BLOCKED, 'Bucket is blocked from sale');
    }
    if (bucket.status !== BUCKET_STATUS.ACTIVE || bucket.retired || bucket.availableMinutes < need) {
      return new HoldRejectedError(CAPACITY_ERROR.CAPACITY_UNAVAILABLE, 'Bucket no longer has the required crew minutes');
    }
    return new HoldRejectedError(CAPACITY_ERROR.CAPACITY_UNAVAILABLE, 'Bucket boundary is already used by another booking');
  }

  private guard(
    reservation: PlanCapacityReservation,
    increments: Parameters<CapacityReservationRepository['reservationChunkGuardAction']>[1],
    now: string,
  ): TransactAction {
    const action = this.repository.reservationChunkGuardAction(reservation, increments, now);
    const update = action.Update as { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> };
    update.UpdateExpression += ', leaseExpiresAt = :leaseUntil';
    update.ExpressionAttributeValues[':leaseUntil'] = this.after(this.config.reservationLeaseSeconds);
    return action;
  }

  private async completeHold(reservation: PlanCapacityReservation): Promise<PlanCapacityReservation> {
    const current = await this.require(reservation.reservationId);
    if (current.status !== RESERVATION_STATUS.HOLDING || current.leaseToken !== reservation.leaseToken) throw new LeaseLostError();
    const allocations = await this.repository.listAllocations(reservation.reservationId);
    const held = allocations.filter((allocation) => allocation.status === ALLOCATION_STATUS.HELD);
    const heldMinutes = held.reduce((sum, allocation) => sum + allocation.crewMinutes, 0);
    if (held.length !== current.expectedAllocations || heldMinutes !== current.requiredCrewMinutes || current.heldMinutes !== heldMinutes) {
      return this.flagReconciliation(current, 'held ownership does not match the manifest');
    }
    const now = this.nowIso();
    const next = this.withoutLease({
      ...current,
      status: RESERVATION_STATUS.HELD,
      heldAt: now,
      holdExpiresAt: this.after(this.config.reservationHoldSeconds),
      version: current.version + 1,
      updatedAt: now,
    });
    await this.save(next, current.version);
    if (current.activationScopeId) await this.repository.markFirstV2Sale(current.activationScopeId, now);
    recordCapacityMetric(CAPACITY_METRIC.HOLD_SUCCEEDED);
    logger.info({
      event: 'capacity_hold_succeeded',
      reservationId: next.reservationId,
      capacityPoolId: next.capacityPoolId,
      allocations: held.length,
      crewMinutes: heldMinutes,
      correlationId: next.correlationId,
    });
    return next;
  }

  // ---------------------------------------------------------------------------
  // Confirm
  // ---------------------------------------------------------------------------

  async confirm(input: {
    reservationId?: unknown;
    paymentAttemptId?: unknown;
    confirmationReference?: unknown;
    paidBillingCycles?: unknown;
    idempotencyKey?: unknown;
  }): Promise<ReservationView> {
    assertReservationsEnabled(this.config);
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const paymentAttemptId = requiredText(input.paymentAttemptId, 'paymentAttemptId');
    const confirmationReference = requiredText(input.confirmationReference, 'confirmationReference');
    const keyHash = sha256(requiredText(input.idempotencyKey, 'idempotencyKey'));
    const reservation = await this.require(reservationId);
    if (reservation.paymentAttemptId !== paymentAttemptId) {
      throw capacityError(CAPACITY_ERROR.PAYMENT_ATTEMPT_MISMATCH, 'Payment attempt does not own this reservation');
    }
    const paid = this.paidCycles(input.paidBillingCycles, reservation.billingCycleCount);

    switch (reservation.status) {
      case RESERVATION_STATUS.CONFIRMED:
        if (reservation.confirmationReference === confirmationReference && reservation.confirmIdempotencyKeyHash === keyHash) {
          return toReservationView(reservation);
        }
        throw capacityError(CAPACITY_ERROR.RESERVATION_ALREADY_CONFIRMED, 'Reservation is already confirmed');
      case RESERVATION_STATUS.CONFIRMING:
        if (reservation.confirmIdempotencyKeyHash !== keyHash) {
          throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Reservation confirmation is in progress');
        }
        if (reservation.leaseExpiresAt && reservation.leaseExpiresAt > this.nowIso()) {
          throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Reservation confirmation is in progress');
        }
        return toReservationView(await this.resume(reservation));
      case RESERVATION_STATUS.HELD:
        break;
      default:
        throw this.stateError(reservation);
    }

    const now = this.nowIso();
    const confirming = {
      ...reservation,
      status: RESERVATION_STATUS.CONFIRMING,
      workflowOperation: WORKFLOW_OPERATION.CONFIRM,
      operationId: this.newId(),
      leaseToken: this.newId(),
      leaseExpiresAt: this.after(this.config.reservationLeaseSeconds),
      appliedChunks: 0,
      confirmationReference,
      confirmIdempotencyKeyHash: keyHash,
      paidBillingCycles: paid,
      version: reservation.version + 1,
      updatedAt: now,
    } satisfies PlanCapacityReservation;
    if (!(await this.trySave(confirming, reservation.version))) {
      return this.confirm(input);
    }
    return toReservationView(await this.runConfirm(confirming));
  }

  private paidCycles(raw: unknown, billingCycleCount: number): number[] {
    if (!Array.isArray(raw) || raw.length === 0) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'paidBillingCycles must list the paid billing cycles');
    }
    const cycles = [...new Set(raw)].sort((left, right) => Number(left) - Number(right));
    cycles.forEach((cycle, index) => {
      if (cycle !== index + 1 || cycle > billingCycleCount) {
        throw capacityError(
          CAPACITY_ERROR.VALIDATION_ERROR,
          `paidBillingCycles must be consecutive cycles starting at 1 (plan has ${billingCycleCount})`,
        );
      }
    });
    return cycles as number[];
  }

  private async runConfirm(reservation: PlanCapacityReservation): Promise<PlanCapacityReservation> {
    const paid = new Set(reservation.paidBillingCycles ?? []);
    try {
      const held = (await this.repository.listAllocations(reservation.reservationId)).filter(
        (allocation) => allocation.status === ALLOCATION_STATUS.HELD,
      );
      let applied = reservation.appliedChunks;
      for (const chunk of this.chunksOf(held.map((allocation) => this.itemOf(allocation)))) {
        await this.applyConfirmChunk(reservation, chunk, paid, applied);
        applied += 1;
      }
      const current = await this.require(reservation.reservationId);
      if (current.status !== RESERVATION_STATUS.CONFIRMING || current.leaseToken !== reservation.leaseToken) throw new LeaseLostError();
      const allocations = await this.repository.listAllocations(reservation.reservationId);
      if (allocations.some((allocation) => allocation.status === ALLOCATION_STATUS.HELD) || current.heldMinutes !== 0) {
        return this.flagReconciliation(current, 'held ownership remains after confirmation');
      }
      const now = this.nowIso();
      const next = this.withoutLease({
        ...current,
        status: RESERVATION_STATUS.CONFIRMED,
        confirmedAt: now,
        version: current.version + 1,
        updatedAt: now,
      });
      await this.save(next, current.version);
      recordCapacityMetric(CAPACITY_METRIC.CONFIRM_SUCCEEDED);
      logger.info({ event: 'capacity_reservation_confirmed', reservationId: next.reservationId, correlationId: next.correlationId });
      return next;
    } catch (error) {
      if (error instanceof LeaseLostError) return this.require(reservation.reservationId);
      if (error instanceof BalanceDriftError) {
        recordCapacityMetric(CAPACITY_METRIC.CONFIRM_REJECTED);
        return this.flagReconciliation(await this.require(reservation.reservationId), error.message);
      }
      throw error;
    }
  }

  private itemOf(allocation: ReservationAllocation): WorkItem {
    return {
      ordinal: allocation.ordinal,
      part: allocation.part,
      ref: { capacityPoolId: allocation.capacityPoolId, date: allocation.date, crewId: allocation.crewId, blockId: allocation.blockId },
      minutes: allocation.crewMinutes,
      expectedSupplyRevision: allocation.expectedSupplyRevision,
      allocation,
      ...(allocation.spanOut ? { spanOutToken: spanTokenFor(allocation.reservationId, allocation.ordinal) } : {}),
    };
  }

  private async applyConfirmChunk(
    reservation: PlanCapacityReservation,
    chunk: readonly WorkItem[],
    paid: ReadonlySet<number>,
    chunkIndex: number,
  ): Promise<void> {
    const now = this.nowIso();
    const renewal = (item: WorkItem) => !paid.has(item.allocation!.billingCycle);
    const minutes = chunk.reduce((sum, item) => sum + item.minutes, 0);
    const renewalItems = chunk.filter(renewal);
    const renewalMinutes = renewalItems.reduce((sum, item) => sum + item.minutes, 0);
    const actions: TransactAction[] = [
      this.guard(
        reservation,
        {
          heldMinutes: -minutes,
          heldAllocations: -chunk.length,
          confirmedMinutes: minutes - renewalMinutes,
          confirmedAllocations: chunk.length - renewalItems.length,
          renewalReservedMinutes: renewalMinutes,
          renewalReservedAllocations: renewalItems.length,
        },
        now,
      ),
      this.repository.chunkCreateAction({
        reservationId: reservation.reservationId,
        workflowOperation: WORKFLOW_OPERATION.CONFIRM,
        operationId: reservation.operationId!,
        chunkIndex,
        allocations: chunk.length,
        crewMinutes: minutes,
        appliedAt: now,
      }),
    ];
    const groups = [...groupByBucket(chunk).values()];
    const bucketStart = actions.length;
    for (const group of groups) {
      actions.push(
        this.repository.bucketConfirmAction(
          group[0].ref,
          group.reduce((sum, item) => sum + item.minutes, 0),
          group.filter(renewal).reduce((sum, item) => sum + item.minutes, 0),
          now,
        ),
      );
    }
    for (const item of chunk) {
      const allocation = item.allocation!;
      actions.push(
        this.repository.allocationPutAction(
          {
            ...allocation,
            status: renewal(item) ? ALLOCATION_STATUS.RENEWAL_RESERVED : ALLOCATION_STATUS.CONFIRMED,
            version: allocation.version + 1,
            updatedAt: now,
          },
          allocation.version,
        ),
      );
    }
    await this.transactWithRetry(actions, (failed) => {
      if (failed.includes(0) || failed.includes(1)) return new LeaseLostError();
      if (failed.some((index) => index >= bucketStart && index < bucketStart + groups.length)) {
        recordCapacityMetric(CAPACITY_METRIC.BALANCE_DRIFT);
        return new BalanceDriftError('bucket held minutes are lower than the reservation holds');
      }
      return new LeaseLostError();
    });
  }

  // ---------------------------------------------------------------------------
  // Release / expire / compensate
  // ---------------------------------------------------------------------------

  async release(input: { reservationId?: unknown; paymentAttemptId?: unknown; reason?: unknown; idempotencyKey?: unknown }): Promise<ReservationView> {
    const reservationId = requiredText(input.reservationId, 'reservationId');
    const paymentAttemptId = requiredText(input.paymentAttemptId, 'paymentAttemptId');
    const reason = input.reason as ReleaseReason;
    if (!CALLER_RELEASE_REASONS.includes(reason)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `reason must be one of ${CALLER_RELEASE_REASONS.join(', ')}`);
    }
    const keyHash = sha256(requiredText(input.idempotencyKey, 'idempotencyKey'));
    const reservation = await this.require(reservationId);
    if (reservation.paymentAttemptId !== paymentAttemptId) {
      throw capacityError(CAPACITY_ERROR.PAYMENT_ATTEMPT_MISMATCH, 'Payment attempt does not own this reservation');
    }
    if (reservation.status === RESERVATION_STATUS.RELEASED) {
      if (reservation.releaseIdempotencyKeyHash === keyHash) return toReservationView(reservation);
      throw capacityError(CAPACITY_ERROR.RESERVATION_RELEASED, 'Reservation is already released');
    }
    if (reservation.status === RESERVATION_STATUS.RELEASING) {
      if (reservation.leaseExpiresAt && reservation.leaseExpiresAt > this.nowIso()) {
        throw capacityError(CAPACITY_ERROR.RESERVATION_IN_PROGRESS, 'Reservation release is in progress');
      }
      return toReservationView(await this.resume(reservation));
    }
    if (reservation.status !== RESERVATION_STATUS.HELD) throw this.stateError(reservation);
    const started = await this.startRelease(reservation, RESERVATION_STATUS.RELEASING, WORKFLOW_OPERATION.RELEASE, {
      releaseReason: reason,
      releaseIdempotencyKeyHash: keyHash,
    });
    if (!started) return this.release(input);
    return toReservationView(await this.runRelease(started));
  }

  private async startRelease(
    reservation: PlanCapacityReservation,
    status: ReservationStatus,
    operation: WorkflowOperation,
    patch: Partial<PlanCapacityReservation>,
  ): Promise<PlanCapacityReservation | null> {
    if (!canTransition(reservation.status, status)) throw this.stateError(reservation);
    const now = this.nowIso();
    const next: PlanCapacityReservation = {
      ...reservation,
      ...patch,
      status,
      workflowOperation: operation,
      operationId: this.newId(),
      leaseToken: this.newId(),
      leaseExpiresAt: this.after(this.config.reservationLeaseSeconds),
      appliedChunks: 0,
      version: reservation.version + 1,
      updatedAt: now,
    };
    delete next.nextExpiryCheckAt;
    return (await this.trySave(next, reservation.version)) ? next : null;
  }

  private async runRelease(reservation: PlanCapacityReservation): Promise<PlanCapacityReservation> {
    try {
      const held = (await this.repository.listAllocations(reservation.reservationId)).filter(
        (allocation) => allocation.status === ALLOCATION_STATUS.HELD,
      );
      let applied = reservation.appliedChunks;
      for (const chunk of this.chunksOf(held.map((allocation) => this.itemOf(allocation)))) {
        await this.applyReleaseChunk(reservation, chunk, applied);
        applied += 1;
      }
      const current = await this.require(reservation.reservationId);
      if (current.status !== reservation.status || current.leaseToken !== reservation.leaseToken) throw new LeaseLostError();
      const remaining = (await this.repository.listAllocations(reservation.reservationId)).filter(
        (allocation) => allocation.status === ALLOCATION_STATUS.HELD,
      );
      if (remaining.length > 0 || current.heldMinutes !== 0) {
        return this.flagReconciliation(current, 'held ownership remains after release');
      }
      const now = this.nowIso();
      const terminal: Record<string, ReservationStatus> = {
        [RESERVATION_STATUS.RELEASING]: RESERVATION_STATUS.RELEASED,
        [RESERVATION_STATUS.EXPIRING]: RESERVATION_STATUS.EXPIRED,
        [RESERVATION_STATUS.COMPENSATING]: RESERVATION_STATUS.FAILED,
      };
      const status = terminal[current.status];
      const next = this.withoutLease({
        ...current,
        status,
        ...(status === RESERVATION_STATUS.RELEASED ? { releasedAt: now } : {}),
        ...(status === RESERVATION_STATUS.EXPIRED ? { expiredAt: now } : {}),
        ...(status === RESERVATION_STATUS.FAILED ? { failedAt: now } : {}),
        version: current.version + 1,
        updatedAt: now,
      });
      await this.save(next, current.version);
      recordCapacityMetric(
        status === RESERVATION_STATUS.RELEASED
          ? CAPACITY_METRIC.RELEASE_SUCCEEDED
          : status === RESERVATION_STATUS.EXPIRED
            ? CAPACITY_METRIC.HOLD_EXPIRED
            : CAPACITY_METRIC.COMPENSATION_COMPLETED,
      );
      logger.info({ event: 'capacity_reservation_released', reservationId: next.reservationId, status, correlationId: next.correlationId });
      return next;
    } catch (error) {
      if (error instanceof LeaseLostError) return this.require(reservation.reservationId);
      if (error instanceof BalanceDriftError) {
        return this.flagReconciliation(await this.require(reservation.reservationId), error.message);
      }
      throw error;
    }
  }

  private async applyReleaseChunk(reservation: PlanCapacityReservation, chunk: readonly WorkItem[], chunkIndex: number): Promise<void> {
    const groups = [...groupByBucket(chunk).values()];
    for (let attempt = 0; ; attempt += 1) {
      const now = this.nowIso();
      const buckets = new Map(
        (await this.repository.batchGetBuckets(groups.map((group) => group[0].ref))).map((bucket) => [bucketId(bucket), bucket]),
      );
      const minutes = chunk.reduce((sum, item) => sum + item.minutes, 0);
      const actions: TransactAction[] = [
        this.guard(
          reservation,
          { heldMinutes: -minutes, heldAllocations: -chunk.length, releasedMinutes: minutes, releasedAllocations: chunk.length },
          now,
        ),
        this.repository.chunkCreateAction({
          reservationId: reservation.reservationId,
          workflowOperation: reservation.workflowOperation!,
          operationId: reservation.operationId!,
          chunkIndex,
          allocations: chunk.length,
          crewMinutes: minutes,
          appliedAt: now,
        }),
      ];
      for (const group of groups) {
        const bucket = buckets.get(bucketId(group[0].ref));
        const release = group.reduce((sum, item) => sum + item.minutes, 0);
        if (!bucket || bucket.heldMinutes < release) {
          recordCapacityMetric(CAPACITY_METRIC.BALANCE_DRIFT);
          throw new BalanceDriftError('bucket held minutes are lower than the reservation holds');
        }
        const tokens = new Set(group.map((item) => item.spanOutToken).filter(Boolean));
        const next: CapacityBucket = {
          ...rebalanceDemand(bucket, bucket.heldMinutes - release, bucket.soldMinutes),
          version: bucket.version + 1,
          updatedAt: now,
        };
        if (next.spanOutLineId && tokens.has(next.spanOutLineId)) delete next.spanOutLineId;
        actions.push(this.repository.bucketReplaceAction(next, bucket.version));
      }
      for (const item of chunk) {
        const allocation = item.allocation!;
        actions.push(
          this.repository.allocationPutAction(
            { ...allocation, status: ALLOCATION_STATUS.RELEASED, version: allocation.version + 1, updatedAt: now },
            allocation.version,
          ),
        );
      }
      actions.push(...this.repository.commercialUsageActions(commercialVisits(chunk), -1, now));
      try {
        await this.repository.transact(actions);
        return;
      } catch (error) {
        const retryable =
          isTransactionContention(error) ||
          (error instanceof ConditionalWriteConflictError &&
            failedIndexes(error).every((index) => index >= 2 && index < 2 + groups.length));
        if (retryable && attempt < MAX_CONTENTION_RETRIES) {
          await sleep(20 * 2 ** attempt + Math.floor(Math.random() * 20));
          continue;
        }
        if (error instanceof ConditionalWriteConflictError || isTransactionContention(error)) throw new LeaseLostError();
        throw error;
      }
    }
  }

  private async compensate(reservation: PlanCapacityReservation, code: CapacityErrorCode, reason: string): Promise<PlanCapacityReservation> {
    const current = await this.require(reservation.reservationId);
    if (current.status !== RESERVATION_STATUS.HOLDING && current.status !== RESERVATION_STATUS.RECONCILIATION_REQUIRED) {
      return current;
    }
    const started = await this.startRelease(current, RESERVATION_STATUS.COMPENSATING, WORKFLOW_OPERATION.COMPENSATE, {
      failureCode: code,
      failureReason: reason,
      releaseReason: RELEASE_REASON.COMPENSATION,
    });
    if (!started) return this.require(reservation.reservationId);
    logger.warn({ event: 'capacity_hold_compensating', reservationId: current.reservationId, code, reason, correlationId: current.correlationId });
    return this.runRelease(started);
  }

  // ---------------------------------------------------------------------------
  // Workers
  // ---------------------------------------------------------------------------

  /** Expires due holds. Checkout holds are released only with a verified payment disposition. */
  async expireDue(limit: number): Promise<{ expired: number; deferred: number; skipped: number }> {
    const due = await this.repository.listDueReservations('expiry', this.nowIso(), limit);
    const result = { expired: 0, deferred: 0, skipped: 0 };
    for (const candidate of due) {
      try {
        const outcome = await this.expireOne(candidate.reservationId);
        result[outcome] += 1;
      } catch (error) {
        result.skipped += 1;
        logger.error({ event: 'capacity_expiry_failed', reservationId: candidate.reservationId, error: String(error) });
      }
    }
    return result;
  }

  async expireOne(reservationId: string): Promise<'expired' | 'deferred' | 'skipped'> {
    const reservation = await this.repository.getReservation(reservationId);
    const now = this.nowIso();
    if (!reservation || reservation.status !== RESERVATION_STATUS.HELD || !reservation.holdExpiresAt || reservation.holdExpiresAt > now) {
      return 'skipped';
    }
    if (reservation.paymentAssociation === PAYMENT_ASSOCIATION.CHECKOUT) {
      const disposition = await this.payments.getDisposition(reservation.paymentAttemptId, reservation.correlationId);
      if (!RELEASABLE_DISPOSITIONS.includes(disposition)) {
        recordCapacityMetric(CAPACITY_METRIC.EXPIRY_DEFERRED_PAYMENT_UNKNOWN);
        logger.warn({ event: 'capacity_expiry_deferred', reservationId, disposition, correlationId: reservation.correlationId });
        await this.trySave(
          {
            ...reservation,
            lastPaymentDisposition: disposition,
            nextExpiryCheckAt: new Date(this.clock.now().getTime() + EXPIRY_RECHECK_MS).toISOString(),
            version: reservation.version + 1,
            updatedAt: now,
          },
          reservation.version,
        );
        return 'deferred';
      }
    }
    const started = await this.startRelease(reservation, RESERVATION_STATUS.EXPIRING, WORKFLOW_OPERATION.EXPIRE, {
      releaseReason: RELEASE_REASON.HOLD_EXPIRED,
    });
    if (!started) return 'skipped';
    const finished = await this.runRelease(started);
    return finished.status === RESERVATION_STATUS.EXPIRED ? 'expired' : 'skipped';
  }

  /** Resumes or compensates workflows whose lease expired (crashed or timed-out invocations). */
  async recoverDue(limit: number): Promise<{ resumed: number; compensated: number; skipped: number }> {
    const due = await this.repository.listDueReservations('work', this.nowIso(), limit);
    const result = { resumed: 0, compensated: 0, skipped: 0 };
    for (const candidate of due) {
      try {
        const reservation = await this.repository.getReservation(candidate.reservationId);
        if (
          !reservation ||
          !IN_PROGRESS_RESERVATION_STATUSES.includes(reservation.status) ||
          (reservation.leaseExpiresAt && reservation.leaseExpiresAt > this.nowIso())
        ) {
          result.skipped += 1;
          continue;
        }
        const wasHolding = reservation.status === RESERVATION_STATUS.HOLDING;
        await this.resume(reservation);
        recordCapacityMetric(CAPACITY_METRIC.WORKFLOW_RESUMED);
        if (wasHolding) result.compensated += 1;
        else result.resumed += 1;
      } catch (error) {
        result.skipped += 1;
        logger.error({ event: 'capacity_recovery_failed', reservationId: candidate.reservationId, error: String(error) });
      }
    }
    return result;
  }

  /**
   * Takes over an abandoned (lease-expired) or reconciliation-flagged workflow.
   * An interrupted hold is never completed by someone else: it is compensated.
   * Confirm, release, expire and compensate are idempotent and roll forward.
   */
  async resume(reservation: PlanCapacityReservation): Promise<PlanCapacityReservation> {
    const now = this.nowIso();
    if (reservation.status === RESERVATION_STATUS.HOLDING) {
      const taken = await this.takeOver(reservation, now);
      if (!taken) return this.require(reservation.reservationId);
      return this.compensate(taken, CAPACITY_ERROR.RESERVATION_FAILED, 'Hold workflow was interrupted and compensated');
    }
    if (reservation.status === RESERVATION_STATUS.RECONCILIATION_REQUIRED) {
      const forward: Partial<Record<WorkflowOperation, ReservationStatus>> = {
        [WORKFLOW_OPERATION.HOLD]: RESERVATION_STATUS.COMPENSATING,
        [WORKFLOW_OPERATION.COMPENSATE]: RESERVATION_STATUS.COMPENSATING,
        [WORKFLOW_OPERATION.CONFIRM]: RESERVATION_STATUS.CONFIRMING,
        [WORKFLOW_OPERATION.RELEASE]: RESERVATION_STATUS.RELEASING,
        [WORKFLOW_OPERATION.EXPIRE]: RESERVATION_STATUS.EXPIRING,
      };
      const status = forward[reservation.workflowOperation ?? WORKFLOW_OPERATION.HOLD]!;
      const next: PlanCapacityReservation = {
        ...reservation,
        status,
        workflowOperation:
          reservation.workflowOperation === WORKFLOW_OPERATION.HOLD ? WORKFLOW_OPERATION.COMPENSATE : reservation.workflowOperation,
        operationId: this.newId(),
        leaseToken: this.newId(),
        leaseExpiresAt: this.after(this.config.reservationLeaseSeconds),
        appliedChunks: 0,
        version: reservation.version + 1,
        updatedAt: now,
      };
      delete next.reconciliationReason;
      if (!(await this.trySave(next, reservation.version))) return this.require(reservation.reservationId);
      return status === RESERVATION_STATUS.CONFIRMING ? this.runConfirm(next) : this.runRelease(next);
    }
    if (!IN_PROGRESS_RESERVATION_STATUSES.includes(reservation.status)) return reservation;
    const taken = await this.takeOver(reservation, now);
    if (!taken) return this.require(reservation.reservationId);
    return taken.status === RESERVATION_STATUS.CONFIRMING ? this.runConfirm(taken) : this.runRelease(taken);
  }

  private async takeOver(reservation: PlanCapacityReservation, now: string): Promise<PlanCapacityReservation | null> {
    if (reservation.leaseExpiresAt && reservation.leaseExpiresAt > now) return null;
    const next: PlanCapacityReservation = {
      ...reservation,
      leaseToken: this.newId(),
      leaseExpiresAt: this.after(this.config.reservationLeaseSeconds),
      version: reservation.version + 1,
      updatedAt: now,
    };
    return (await this.trySave(next, reservation.version)) ? next : null;
  }

  // ---------------------------------------------------------------------------
  // Persistence helpers
  // ---------------------------------------------------------------------------

  private withoutLease(reservation: PlanCapacityReservation): PlanCapacityReservation {
    const next = { ...reservation };
    delete next.leaseToken;
    delete next.leaseExpiresAt;
    return next;
  }

  private async save(next: PlanCapacityReservation, expectedVersion: number): Promise<void> {
    await this.repository.transact([this.repository.reservationPutAction(next, expectedVersion)]);
  }

  private async trySave(next: PlanCapacityReservation, expectedVersion: number): Promise<boolean> {
    try {
      await this.save(next, expectedVersion);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  private async transactWithRetry(actions: TransactAction[], classify: (failed: readonly number[]) => Error): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.repository.transact(actions);
        return;
      } catch (error) {
        if (isTransactionContention(error) && attempt < MAX_CONTENTION_RETRIES) {
          await sleep(20 * 2 ** attempt + Math.floor(Math.random() * 20));
          continue;
        }
        if (isTransactionContention(error)) throw new LeaseLostError();
        if (error instanceof ConditionalWriteConflictError) throw classify(failedIndexes(error));
        throw error;
      }
    }
  }

  private async flagReconciliation(reservation: PlanCapacityReservation, reason: string): Promise<PlanCapacityReservation> {
    const now = this.nowIso();
    const next = this.withoutLease({
      ...reservation,
      status: RESERVATION_STATUS.RECONCILIATION_REQUIRED,
      reconciliationReason: reason,
      version: reservation.version + 1,
      updatedAt: now,
    });
    if (!(await this.trySave(next, reservation.version))) return this.require(reservation.reservationId);
    recordCapacityMetric(CAPACITY_METRIC.RECONCILIATION_REQUIRED);
    logger.error({ event: 'capacity_reservation_reconciliation_required', reservationId: reservation.reservationId, reason });
    return next;
  }

  private stateError(reservation: PlanCapacityReservation): CapacityReservationError {
    const byStatus: Partial<Record<ReservationStatus, CapacityErrorCode>> = {
      [RESERVATION_STATUS.HOLDING]: CAPACITY_ERROR.RESERVATION_IN_PROGRESS,
      [RESERVATION_STATUS.CONFIRMING]: CAPACITY_ERROR.RESERVATION_IN_PROGRESS,
      [RESERVATION_STATUS.RELEASING]: CAPACITY_ERROR.RESERVATION_IN_PROGRESS,
      [RESERVATION_STATUS.COMPENSATING]: CAPACITY_ERROR.RESERVATION_IN_PROGRESS,
      [RESERVATION_STATUS.EXPIRING]: CAPACITY_ERROR.RESERVATION_EXPIRED,
      [RESERVATION_STATUS.EXPIRED]: CAPACITY_ERROR.RESERVATION_EXPIRED,
      [RESERVATION_STATUS.CONFIRMED]: CAPACITY_ERROR.RESERVATION_ALREADY_CONFIRMED,
      [RESERVATION_STATUS.RELEASED]: CAPACITY_ERROR.RESERVATION_RELEASED,
      [RESERVATION_STATUS.FAILED]: CAPACITY_ERROR.RESERVATION_FAILED,
      [RESERVATION_STATUS.RECONCILIATION_REQUIRED]: CAPACITY_ERROR.RECONCILIATION_REQUIRED,
    };
    return capacityError(
      byStatus[reservation.status] ?? CAPACITY_ERROR.RESERVATION_STATE_CONFLICT,
      `Reservation is ${reservation.status}`,
      { reservationId: reservation.reservationId, status: reservation.status },
    );
  }
}

let service: CapacityReservationService | undefined;

export function getCapacityReservationService(): CapacityReservationService {
  service ??= new CapacityReservationService(
    undefined,
    undefined,
    undefined,
    paymentDispositionProviderFromEnv() ?? unverifiedPaymentDispositions,
  );
  return service;
}
