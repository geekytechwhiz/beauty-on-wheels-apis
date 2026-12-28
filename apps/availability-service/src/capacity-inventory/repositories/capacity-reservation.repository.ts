import { ConditionalWriteConflictError } from '@api-hub/utils';

import { CAPACITY_ENTITY, CAPACITY_SCHEMA_VERSION, INVENTORY_MODE } from '../domain/constants';
import type { CapacityBucket } from '../domain/capacity-bucket';
import { CapacityKeys, monthOf } from '../domain/keys';
import {
  ALLOCATION_STATUS,
  IN_PROGRESS_RESERVATION_STATUSES,
  RESERVATION_STATUS,
  SUPPLY_FENCE_STATUS,
  type ReservationStatus,
} from '../domain/reservation-constants';
import type { PoolActivationFence } from '../domain/activation';
import type {
  AllocationManifest,
  AllocationManifestLine,
  AllocationMigration,
  CapacityIdempotencyRecord,
  PlanCapacityReservation,
  ReservationAllocation,
  ReservationWorkflowChunk,
  SupplyChangeFence,
} from '../domain/reservation-records';
import { CapacityInventoryRepository, DOMAIN_SCHEMA_VERSION, type Page, type TransactAction } from './capacity-inventory.repository';

/** Ownership records that still hold or have sold minutes in a bucket. */
export const ACTIVE_ALLOCATION_STATUSES: readonly string[] = [
  ALLOCATION_STATUS.HELD,
  ALLOCATION_STATUS.CONFIRMED,
  ALLOCATION_STATUS.RENEWAL_RESERVED,
];

/** DynamoDB cancelled a transaction because another transaction touched the same item. */
export function isTransactionContention(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const named = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (named.name === 'TransactionConflictException') return true;
  return (
    named.name === 'TransactionCanceledException' &&
    (named.CancellationReasons ?? []).some((reason) => reason.Code === 'TransactionConflict')
  );
}

export function failedIndexes(error: unknown): readonly number[] {
  return error instanceof ConditionalWriteConflictError ? (error.failedTransactItemIndexes ?? []) : [];
}

export interface BucketRef {
  capacityPoolId: string;
  date: string;
  crewId: string;
  blockId: string;
}

export class CapacityReservationRepository extends CapacityInventoryRepository {
  private putAction(item: Record<string, unknown>, condition?: string): TransactAction {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: item,
        ...(condition ? { ConditionExpression: condition } : {}),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Manifests (immutable)
  // ---------------------------------------------------------------------------

  manifestLineAction(line: AllocationManifestLine): TransactAction {
    return this.putAction(
      {
        ...line,
        PK: CapacityKeys.manifestPk(line.manifestId),
        SK: CapacityKeys.manifestLineSk(line.ordinal),
        entityType: CAPACITY_ENTITY.MANIFEST_LINE,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
      },
      'attribute_not_exists(PK)',
    );
  }

  /** Lines first (invisible without a header), then header + idempotency record atomically. */
  async createManifest(
    manifest: AllocationManifest,
    lines: readonly AllocationManifestLine[],
    idempotency: CapacityIdempotencyRecord,
  ): Promise<void> {
    for (let index = 0; index < lines.length; index += 50) {
      await this.transact(lines.slice(index, index + 50).map((line) => this.manifestLineAction(line)));
    }
    await this.transact([
      this.putAction(
        {
          ...manifest,
          PK: CapacityKeys.manifestPk(manifest.manifestId),
          SK: CapacityKeys.manifestMetaSk(),
          entityType: CAPACITY_ENTITY.MANIFEST,
        },
        'attribute_not_exists(PK)',
      ),
      this.idempotencyPutAction(idempotency),
    ]);
  }

  async getManifest(manifestId: string): Promise<AllocationManifest | null> {
    return this.getItem<AllocationManifest>(
      { PK: CapacityKeys.manifestPk(manifestId), SK: CapacityKeys.manifestMetaSk() },
      true,
      DOMAIN_SCHEMA_VERSION,
    );
  }

  async listManifestLines(manifestId: string): Promise<AllocationManifestLine[]> {
    return this.collect<AllocationManifestLine>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': CapacityKeys.manifestPk(manifestId), ':prefix': CapacityKeys.manifestLinePrefix() },
        ConsistentRead: true,
      },
      2_000,
    );
  }

  // ---------------------------------------------------------------------------
  // Idempotency
  // ---------------------------------------------------------------------------

  idempotencyPutAction(record: CapacityIdempotencyRecord): TransactAction {
    return this.putAction(
      {
        ...record,
        PK: CapacityKeys.idempotencyPk(record.scope, record.keyHash),
        SK: CapacityKeys.idempotencySk(),
        entityType: CAPACITY_ENTITY.IDEMPOTENCY,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
      },
      'attribute_not_exists(PK)',
    );
  }

  async getIdempotency(scope: string, keyHash: string): Promise<CapacityIdempotencyRecord | null> {
    return this.getItem<CapacityIdempotencyRecord>({ PK: CapacityKeys.idempotencyPk(scope, keyHash), SK: CapacityKeys.idempotencySk() });
  }

  // ---------------------------------------------------------------------------
  // Reservations
  // ---------------------------------------------------------------------------

  reservationItem(reservation: PlanCapacityReservation): Record<string, unknown> {
    const inProgress = IN_PROGRESS_RESERVATION_STATUSES.includes(reservation.status);
    let gsi: Record<string, string> = {};
    if (inProgress && reservation.leaseExpiresAt) {
      gsi = {
        GSI1PK: CapacityKeys.reservationWorkGsiPk(),
        GSI1SK: CapacityKeys.reservationDueGsiSk(reservation.leaseExpiresAt, reservation.reservationId),
      };
    } else if (reservation.status === RESERVATION_STATUS.HELD && reservation.holdExpiresAt) {
      gsi = {
        GSI1PK: CapacityKeys.reservationExpiryGsiPk(),
        GSI1SK: CapacityKeys.reservationDueGsiSk(reservation.nextExpiryCheckAt ?? reservation.holdExpiresAt, reservation.reservationId),
      };
    } else if (reservation.status === RESERVATION_STATUS.RECONCILIATION_REQUIRED) {
      gsi = {
        GSI1PK: CapacityKeys.reservationAttentionGsiPk(),
        GSI1SK: CapacityKeys.reservationDueGsiSk(reservation.updatedAt, reservation.reservationId),
      };
    }
    return {
      ...reservation,
      PK: CapacityKeys.reservationPk(reservation.reservationId),
      SK: CapacityKeys.reservationMetaSk(),
      entityType: CAPACITY_ENTITY.RESERVATION,
      ...gsi,
    };
  }

  reservationPutAction(reservation: PlanCapacityReservation, expectedVersion: number | null): TransactAction {
    return this.conditionalPut(this.reservationItem(reservation), expectedVersion);
  }

  /**
   * Chunk guard: the reservation must still be in `status` under this lease. Bumps
   * progress counters in the same transaction as the inventory change.
   */
  reservationChunkGuardAction(
    reservation: Pick<PlanCapacityReservation, 'reservationId' | 'status' | 'leaseToken'>,
    increments: Partial<Record<'heldMinutes' | 'heldAllocations' | 'confirmedMinutes' | 'confirmedAllocations' | 'renewalReservedMinutes' | 'renewalReservedAllocations' | 'releasedMinutes' | 'releasedAllocations', number>>,
    now: string,
  ): TransactAction {
    const names: Record<string, string> = { '#status': 'status', '#version': 'version' };
    const values: Record<string, unknown> = {
      ':status': reservation.status,
      ':lease': reservation.leaseToken,
      ':one': 1,
      ':now': now,
    };
    const sets = ['appliedChunks = appliedChunks + :one', '#version = #version + :one', 'updatedAt = :now'];
    for (const [field, value] of Object.entries(increments)) {
      if (!value) continue;
      sets.push(`${field} = ${field} + :${field}`);
      values[`:${field}`] = value;
    }
    return {
      Update: {
        TableName: this.getTableName(),
        Key: { PK: CapacityKeys.reservationPk(reservation.reservationId), SK: CapacityKeys.reservationMetaSk() },
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: '#status = :status AND leaseToken = :lease',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      },
    };
  }

  reservationStatusCheckAction(reservationId: string, statuses: readonly ReservationStatus[]): TransactAction {
    const values: Record<string, unknown> = {};
    const clauses = statuses.map((status, index) => {
      values[`:s${index}`] = status;
      return `#status = :s${index}`;
    });
    return {
      ConditionCheck: {
        TableName: this.getTableName(),
        Key: { PK: CapacityKeys.reservationPk(reservationId), SK: CapacityKeys.reservationMetaSk() },
        ConditionExpression: clauses.join(' OR '),
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: values,
      },
    };
  }

  /** Header + one-reservation-per-payment-attempt pointer + plan pointer + idempotency, atomically. */
  async createReservation(reservation: PlanCapacityReservation, idempotency: CapacityIdempotencyRecord): Promise<void> {
    await this.transact([
      this.reservationPutAction(reservation, null),
      this.putAction(
        {
          PK: CapacityKeys.paymentAttemptPk(reservation.paymentAttemptId),
          SK: CapacityKeys.paymentAttemptSk(),
          entityType: CAPACITY_ENTITY.RESERVATION_ATTEMPT_POINTER,
          schemaVersion: CAPACITY_SCHEMA_VERSION,
          paymentAttemptId: reservation.paymentAttemptId,
          reservationId: reservation.reservationId,
          planId: reservation.planId,
          createdAt: reservation.createdAt,
        },
        'attribute_not_exists(PK)',
      ),
      this.putAction({
        PK: CapacityKeys.planPk(reservation.planId),
        SK: CapacityKeys.planReservationSk(reservation.createdAt, reservation.reservationId),
        entityType: CAPACITY_ENTITY.RESERVATION_PLAN_POINTER,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
        planId: reservation.planId,
        reservationId: reservation.reservationId,
        paymentAttemptId: reservation.paymentAttemptId,
        createdAt: reservation.createdAt,
      }),
      this.idempotencyPutAction(idempotency),
    ]);
  }

  async getReservation(reservationId: string): Promise<PlanCapacityReservation | null> {
    return this.getItem<PlanCapacityReservation>(
      { PK: CapacityKeys.reservationPk(reservationId), SK: CapacityKeys.reservationMetaSk() },
      true,
      DOMAIN_SCHEMA_VERSION,
    );
  }

  async getReservationIdForAttempt(paymentAttemptId: string): Promise<string | null> {
    const pointer = await this.getItem<{ reservationId: string }>({
      PK: CapacityKeys.paymentAttemptPk(paymentAttemptId),
      SK: CapacityKeys.paymentAttemptSk(),
    });
    return pointer?.reservationId ?? null;
  }

  async listReservationIdsForPlan(planId: string, limit: number, cursor?: string): Promise<Page<string>> {
    const page = await this.page<{ reservationId: string }>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': CapacityKeys.planPk(planId), ':prefix': CapacityKeys.planReservationPrefix() },
      },
      limit,
      cursor,
    );
    return { items: page.items.map((item) => item.reservationId), nextCursor: page.nextCursor };
  }

  async listDueReservations(kind: 'expiry' | 'work', nowIso: string, limit: number): Promise<PlanCapacityReservation[]> {
    const page = await this.page<PlanCapacityReservation>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK <= :to',
        ExpressionAttributeValues: {
          ':pk': kind === 'expiry' ? CapacityKeys.reservationExpiryGsiPk() : CapacityKeys.reservationWorkGsiPk(),
          ':to': `${nowIso}#~`,
        },
      },
      limit,
      undefined,
      DOMAIN_SCHEMA_VERSION,
    );
    return page.items;
  }

  async listAttentionReservations(limit: number, cursor?: string): Promise<Page<PlanCapacityReservation>> {
    return this.page<PlanCapacityReservation>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': CapacityKeys.reservationAttentionGsiPk() },
      },
      limit,
      cursor,
      DOMAIN_SCHEMA_VERSION,
    );
  }

  // ---------------------------------------------------------------------------
  // Ownership (allocation) records
  // ---------------------------------------------------------------------------

  allocationItem(allocation: ReservationAllocation): Record<string, unknown> {
    const active = ACTIVE_ALLOCATION_STATUSES.includes(allocation.status);
    return {
      ...allocation,
      PK: CapacityKeys.reservationPk(allocation.reservationId),
      SK: CapacityKeys.allocationSk(allocation.ordinal, allocation.part),
      entityType: CAPACITY_ENTITY.RESERVATION_ALLOCATION,
      schemaVersion: CAPACITY_SCHEMA_VERSION,
      ...(active
        ? {
            GSI1PK: CapacityKeys.ownerGsiPk(allocation.capacityPoolId, allocation.date),
            GSI1SK: CapacityKeys.ownerGsiSk(allocation.crewId, allocation.blockId, allocation.reservationId, allocation.ordinal, allocation.part),
          }
        : {}),
    };
  }

  allocationCreateAction(allocation: ReservationAllocation): TransactAction {
    return this.putAction(this.allocationItem(allocation), 'attribute_not_exists(PK)');
  }

  allocationPutAction(allocation: ReservationAllocation, expectedVersion: number): TransactAction {
    return this.conditionalPut(this.allocationItem(allocation), expectedVersion);
  }

  async listAllocations(reservationId: string): Promise<ReservationAllocation[]> {
    return this.collect<ReservationAllocation>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': CapacityKeys.reservationPk(reservationId), ':prefix': CapacityKeys.allocationPrefix() },
        ConsistentRead: true,
      },
      2_000,
    );
  }

  async getAllocation(reservationId: string, ordinal: number, part: number): Promise<ReservationAllocation | null> {
    return this.getItem<ReservationAllocation>({
      PK: CapacityKeys.reservationPk(reservationId),
      SK: CapacityKeys.allocationSk(ordinal, part),
    });
  }

  /** Active owners of one pool-date (optionally one bucket), via the sparse owner index. */
  async listOwners(capacityPoolId: string, date: string, bucket?: { crewId: string; blockId: string }): Promise<ReservationAllocation[]> {
    return this.collect<ReservationAllocation>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: bucket ? 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)' : 'GSI1PK = :pk',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.ownerGsiPk(capacityPoolId, date),
          ...(bucket ? { ':prefix': CapacityKeys.ownerGsiBucketPrefix(bucket.crewId, bucket.blockId) } : {}),
        },
      },
      5_000,
    );
  }

  // ---------------------------------------------------------------------------
  // Workflow chunks
  // ---------------------------------------------------------------------------

  chunkCreateAction(chunk: ReservationWorkflowChunk): TransactAction {
    return this.putAction(
      {
        ...chunk,
        PK: CapacityKeys.reservationPk(chunk.reservationId),
        SK: CapacityKeys.reservationChunkSk(chunk.workflowOperation, chunk.operationId, chunk.chunkIndex),
        entityType: CAPACITY_ENTITY.RESERVATION_CHUNK,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
      },
      'attribute_not_exists(PK)',
    );
  }

  async listAppliedChunks(reservationId: string, operation: string, operationId: string): Promise<ReservationWorkflowChunk[]> {
    return this.collect<ReservationWorkflowChunk>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.reservationPk(reservationId),
          ':prefix': CapacityKeys.reservationChunkPrefix(operation, operationId),
        },
        ConsistentRead: true,
      },
      1_000,
    );
  }

  // ---------------------------------------------------------------------------
  // Buckets (reservation-side mutations)
  // ---------------------------------------------------------------------------

  bucketKeyOf(ref: BucketRef): { PK: string; SK: string } {
    return { PK: CapacityKeys.bucketPk(ref.capacityPoolId, monthOf(ref.date)), SK: CapacityKeys.bucketSk(ref.date, ref.crewId, ref.blockId) };
  }

  async getBucket(ref: BucketRef): Promise<CapacityBucket | null> {
    return this.getItem<CapacityBucket>(this.bucketKeyOf(ref));
  }

  async batchGetBuckets(refs: readonly BucketRef[]): Promise<CapacityBucket[]> {
    const buckets: CapacityBucket[] = [];
    for (let index = 0; index < refs.length; index += 100) {
      const items = await this.batchGet<Record<string, unknown>>({
        RequestItems: {
          [this.getTableName()]: { Keys: refs.slice(index, index + 100).map((ref) => this.bucketKeyOf(ref)), ConsistentRead: true },
        },
      });
      buckets.push(...(items.map((item) => this.stripBucket(item))));
    }
    return buckets;
  }

  private stripBucket(item: Record<string, unknown>): CapacityBucket {
    const copy = { ...item };
    for (const attribute of ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'entityType', 'schemaVersion']) delete copy[attribute];
    return copy as unknown as CapacityBucket;
  }

  /**
   * Hold minutes in a bucket by increment, so concurrent holds on different
   * minutes of one bucket do not serialize on its version. The condition proves
   * the bucket is sellable, unchanged in supply and has room.
   */
  bucketHoldAction(ref: BucketRef, minutes: number, expectedSupplyRevision: number, spanOutLineId: string | undefined, now: string): TransactAction {
    return {
      Update: {
        TableName: this.getTableName(),
        Key: this.bucketKeyOf(ref),
        UpdateExpression:
          'SET heldMinutes = heldMinutes + :minutes, availableMinutes = availableMinutes - :minutes, #version = #version + :one, updatedAt = :now' +
          (spanOutLineId ? ', spanOutLineId = :spanOut' : ''),
        ConditionExpression:
          '#status = :active AND retired = :false AND availableMinutes >= :minutes AND inventoryRevision = :revision' +
          (spanOutLineId ? ' AND attribute_not_exists(spanOutLineId)' : ''),
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: {
          ':minutes': minutes,
          ':one': 1,
          ':now': now,
          ':active': 'active',
          ':false': false,
          ':revision': expectedSupplyRevision,
          ...(spanOutLineId ? { ':spanOut': spanOutLineId } : {}),
        },
      },
    };
  }

  /** Held → sold by increment; balances (available/deficit/status) are unchanged by construction. */
  bucketConfirmAction(ref: BucketRef, minutes: number, renewalMinutes: number, now: string): TransactAction {
    return {
      Update: {
        TableName: this.getTableName(),
        Key: this.bucketKeyOf(ref),
        UpdateExpression:
          'SET heldMinutes = heldMinutes - :minutes, soldMinutes = soldMinutes + :minutes, renewalReservedMinutes = if_not_exists(renewalReservedMinutes, :zero) + :renewal, #version = #version + :one, updatedAt = :now',
        ConditionExpression: 'heldMinutes >= :minutes',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':minutes': minutes, ':renewal': renewalMinutes, ':zero': 0, ':one': 1, ':now': now },
      },
    };
  }

  /** Available → renewal-reserved for a cycle added to a confirmed plan. Same sellability proof as a hold. */
  bucketRenewalReserveAction(ref: BucketRef, minutes: number, expectedSupplyRevision: number, spanOutLineId: string | undefined, now: string): TransactAction {
    return {
      Update: {
        TableName: this.getTableName(),
        Key: this.bucketKeyOf(ref),
        UpdateExpression:
          'SET soldMinutes = soldMinutes + :minutes, renewalReservedMinutes = if_not_exists(renewalReservedMinutes, :zero) + :minutes, availableMinutes = availableMinutes - :minutes, #version = #version + :one, updatedAt = :now' +
          (spanOutLineId ? ', spanOutLineId = :spanOut' : ''),
        ConditionExpression:
          '#status = :active AND retired = :false AND availableMinutes >= :minutes AND inventoryRevision = :revision' +
          (spanOutLineId ? ' AND attribute_not_exists(spanOutLineId)' : ''),
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: {
          ':minutes': minutes,
          ':zero': 0,
          ':one': 1,
          ':now': now,
          ':active': 'active',
          ':false': false,
          ':revision': expectedSupplyRevision,
          ...(spanOutLineId ? { ':spanOut': spanOutLineId } : {}),
        },
      },
    };
  }

  /** Renewal-reserved → paid: sold minutes are unchanged; only the renewal share shrinks. */
  bucketRenewalConfirmAction(ref: BucketRef, minutes: number, now: string): TransactAction {
    return {
      Update: {
        TableName: this.getTableName(),
        Key: this.bucketKeyOf(ref),
        UpdateExpression: 'SET renewalReservedMinutes = renewalReservedMinutes - :minutes, #version = #version + :one, updatedAt = :now',
        ConditionExpression: 'renewalReservedMinutes >= :minutes',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':minutes': minutes, ':one': 1, ':now': now },
      },
    };
  }

  /**
   * Renewal chunk guard: the reservation is still confirmed and this exact renewal
   * operation still owns it. Moves counters in the same transaction as ownership.
   */
  renewalChunkGuardAction(
    reservationId: string,
    idempotencyKeyHash: string,
    increments: Partial<Record<'confirmedMinutes' | 'confirmedAllocations' | 'renewalReservedMinutes' | 'renewalReservedAllocations' | 'releasedMinutes' | 'releasedAllocations', number>>,
    leaseUntil: string,
    now: string,
  ): TransactAction {
    const values: Record<string, unknown> = {
      ':confirmed': 'confirmed',
      ':key': idempotencyKeyHash,
      ':one': 1,
      ':now': now,
      ':lease': leaseUntil,
    };
    const sets = [
      'renewalAppliedChunks = renewalAppliedChunks + :one',
      'renewalLeaseExpiresAt = :lease',
      '#version = #version + :one',
      'updatedAt = :now',
    ];
    for (const [field, value] of Object.entries(increments)) {
      if (!value) continue;
      sets.push(`${field} = ${field} + :${field}`);
      values[`:${field}`] = value;
    }
    return {
      Update: {
        TableName: this.getTableName(),
        Key: { PK: CapacityKeys.reservationPk(reservationId), SK: CapacityKeys.reservationMetaSk() },
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: '#status = :confirmed AND renewalOperationKeyHash = :key',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: values,
      },
    };
  }

  /**
   * Moves the visits-per-date counters of commercially counted allocations, one write per
   * (pool, date, commitment). Adding visits proves the commitment's daily ceiling still has
   * room; removing them is unconditional so a release can never be refused.
   */
  commercialUsageActions(
    visits: ReadonlyArray<{ capacityPoolId: string; date: string; commitmentId?: string; maxVisitsPerDay?: number }>,
    direction: 1 | -1,
    now: string,
  ): TransactAction[] {
    const groups = new Map<string, { capacityPoolId: string; date: string; commitmentId: string; count: number; max?: number }>();
    for (const visit of visits) {
      if (!visit.commitmentId) continue;
      const key = `${visit.capacityPoolId}|${visit.date}|${visit.commitmentId}`;
      const group = groups.get(key) ?? { capacityPoolId: visit.capacityPoolId, date: visit.date, commitmentId: visit.commitmentId, count: 0 };
      group.count += 1;
      if (visit.maxVisitsPerDay !== undefined) group.max = visit.maxVisitsPerDay;
      groups.set(key, group);
    }
    return [...groups.values()].map((group) => ({
      Update: {
        TableName: this.getTableName(),
        Key: {
          PK: CapacityKeys.bucketPk(group.capacityPoolId, monthOf(group.date)),
          SK: CapacityKeys.commercialUsageSk(group.date, group.commitmentId),
        },
        UpdateExpression:
          'SET usedVisits = if_not_exists(usedVisits, :zero) + :count, capacityPoolId = :pool, #date = :date, commitmentId = :commitment, entityType = :entity, schemaVersion = :schema, updatedAt = :now',
        ...(direction === 1 && group.max !== undefined
          ? {
              ConditionExpression:
                group.count <= group.max ? 'attribute_not_exists(usedVisits) OR usedVisits <= :room' : 'attribute_exists(PK) AND usedVisits <= :room',
            }
          : {}),
        ExpressionAttributeNames: { '#date': 'date' },
        ExpressionAttributeValues: {
          ':zero': 0,
          ':count': direction * group.count,
          ':pool': group.capacityPoolId,
          ':date': group.date,
          ':commitment': group.commitmentId,
          ':entity': CAPACITY_ENTITY.COMMERCIAL_USAGE,
          ':schema': CAPACITY_SCHEMA_VERSION,
          ':now': now,
          ...(direction === 1 && group.max !== undefined ? { ':room': group.max - group.count } : {}),
        },
      },
    }));
  }

  /** Read-modify-write bucket replacement for releases and migrations (recomputed balances). */
  bucketReplaceAction(bucket: CapacityBucket, expectedVersion: number): TransactAction {
    return this.conditionalPut(this.bucketItem(bucket), expectedVersion);
  }

  /**
   * New holds require a shadow pool (Phase 3 never holds live inventory), a
   * published revision with no generation pending, and no active supply fence.
   */
  poolHoldGuardAction(capacityPoolId: string, now: string): TransactAction {
    return {
      ConditionCheck: {
        TableName: this.getTableName(),
        Key: { PK: CapacityKeys.poolPk(capacityPoolId), SK: CapacityKeys.poolMetaSk() },
        ConditionExpression:
          'inventoryMode = :shadow AND activeInventoryRevision > :zero AND activeInventoryRevision = desiredInventoryRevision AND (attribute_not_exists(supplyFenceId) OR supplyFenceExpiresAt < :now)',
        ExpressionAttributeValues: { ':shadow': INVENTORY_MODE.SHADOW, ':zero': 0, ':now': now },
      },
    };
  }

  /**
   * Checked inside every V2 hold chunk. A pool without a fence row was never
   * enrolled in a scope (Phase 3–5 shadow testing); `requireAuthoritative`
   * demands an enrolled pool whose scope currently lets V2 sell at the exact
   * activation version the hold started under.
   */
  poolActivationGuardAction(capacityPoolId: string, requirement: { requireAuthoritative: boolean; activationVersion?: number }): TransactAction {
    const key = { PK: CapacityKeys.poolPk(capacityPoolId), SK: CapacityKeys.poolActivationSk() };
    if (requirement.requireAuthoritative) {
      return {
        ConditionCheck: {
          TableName: this.getTableName(),
          Key: key,
          ConditionExpression: 'salesOpen = :open AND activationVersion = :version',
          ExpressionAttributeValues: { ':open': true, ':version': requirement.activationVersion ?? -1 },
        },
      };
    }
    return {
      ConditionCheck: {
        TableName: this.getTableName(),
        Key: key,
        ConditionExpression: 'attribute_not_exists(PK) OR salesOpen = :open',
        ExpressionAttributeValues: { ':open': true },
      },
    };
  }

  async getPoolFence(capacityPoolId: string): Promise<PoolActivationFence | null> {
    return this.getItem<PoolActivationFence>({ PK: CapacityKeys.poolPk(capacityPoolId), SK: CapacityKeys.poolActivationSk() });
  }

  /**
   * Records the first V2 sale once; afterwards rollback to legacy is refused.
   * Bumps the scope version so an operator transition built from an earlier
   * read fails its version check instead of overwriting the marker.
   */
  async markFirstV2Sale(scopeId: string, at: string): Promise<void> {
    try {
      await this.transact([
        {
          Update: {
            TableName: this.getTableName(),
            Key: { PK: CapacityKeys.activationScopePk(scopeId), SK: CapacityKeys.activationMetaSk() },
            UpdateExpression: 'SET firstV2SaleAt = :at, #version = #version + :one',
            ConditionExpression: 'attribute_exists(PK) AND attribute_not_exists(firstV2SaleAt)',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':at': at, ':one': 1 },
          },
        },
      ]);
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Supply fences and migrations
  // ---------------------------------------------------------------------------

  fencePutAction(fence: SupplyChangeFence, expectedVersion: number | null): TransactAction {
    return this.conditionalPut(
      {
        ...fence,
        PK: CapacityKeys.poolPk(fence.capacityPoolId),
        SK: CapacityKeys.supplyFenceSk(fence.fenceId),
        entityType: CAPACITY_ENTITY.SUPPLY_FENCE,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
        ...(fence.status === SUPPLY_FENCE_STATUS.ACTIVE
          ? { GSI1PK: CapacityKeys.supplyFenceGsiPk(), GSI1SK: CapacityKeys.supplyFenceGsiSk(fence.expiresAt, fence.capacityPoolId, fence.fenceId) }
          : {}),
      },
      expectedVersion,
    );
  }

  async getFence(capacityPoolId: string, fenceId: string): Promise<SupplyChangeFence | null> {
    return this.getItem<SupplyChangeFence>({ PK: CapacityKeys.poolPk(capacityPoolId), SK: CapacityKeys.supplyFenceSk(fenceId) });
  }

  async listExpiredFences(nowIso: string, limit: number): Promise<SupplyChangeFence[]> {
    const page = await this.page<SupplyChangeFence>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK <= :to',
        ExpressionAttributeValues: { ':pk': CapacityKeys.supplyFenceGsiPk(), ':to': `${nowIso}#~` },
      },
      limit,
    );
    return page.items;
  }

  migrationCreateAction(migration: AllocationMigration): TransactAction {
    return this.putAction(
      {
        ...migration,
        PK: CapacityKeys.reservationPk(migration.reservationId),
        SK: CapacityKeys.migrationSk(migration.migrationId),
        entityType: CAPACITY_ENTITY.MIGRATION,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
      },
      'attribute_not_exists(PK)',
    );
  }

  async getMigration(reservationId: string, migrationId: string): Promise<AllocationMigration | null> {
    return this.getItem<AllocationMigration>({ PK: CapacityKeys.reservationPk(reservationId), SK: CapacityKeys.migrationSk(migrationId) });
  }
}

let repository: CapacityReservationRepository | undefined;

export function getCapacityReservationRepository(): CapacityReservationRepository {
  repository ??= new CapacityReservationRepository();
  return repository;
}
