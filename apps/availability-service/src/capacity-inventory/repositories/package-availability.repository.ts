import { BatchGetCommand, type BatchGetCommandOutput } from '@aws-sdk/lib-dynamodb';
import { ConditionalWriteConflictError, ddbDocClient, sendDoc } from '@api-hub/utils';

import { CAPACITY_ENTITY, CAPACITY_SCHEMA_VERSION } from '../domain/constants';
import { AVAILABILITY_WORK_SHARDS, CapacityKeys, availabilityWorkShard } from '../domain/keys';
import type {
  AvailabilityReason,
  AvailabilitySignals,
  PackageAvailabilityInventoryMode,
  PackageAvailabilityRequirements,
  PackageAvailabilityStatus,
  PoolProvenance,
  SubscriptionCountClassification,
} from '../domain/package-availability';
import { CapacityInventoryRepository, type Page } from './capacity-inventory.repository';

type Key = { PK: string; SK: string };

const BATCH_GET_SIZE = 100;
const BATCH_GET_ATTEMPTS = 5;
const MAX_COMMUNITY_PROJECTIONS = 2_000;
const PROJECTION_PAGE_SIZE = 200;

/**
 * Durable remainder of a community invalidation. The stream consumer pages
 * through projections within a time budget; whatever it could not reach is
 * persisted here with a cursor and finished by the worker, so no projection is
 * skipped because a community is large.
 */
export interface AvailabilityFanOutTask {
  taskId: string;
  communityId: string;
  /** Empty means every vendor, e.g. a removed pool whose vendor is unknown. */
  vendorIds: string[];
  fromDate: string;
  cursor?: string;
  pagesProcessed: number;
  invalidated: number;
  dueAt: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  attempts: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReconcileCursor {
  /** Last community fully reconciled in the registry order. */
  communityCursor?: string;
  /** Resume point inside the community currently being reconciled. */
  communityId?: string;
  projectionCursor?: string;
  sweeps: number;
  updatedAt: string;
}
const INTERNAL_ATTRIBUTES = ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'entityType', 'schemaVersion', 'ttl'] as const;

export class AvailabilityStoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AvailabilityStoreUnavailableError';
  }
}

/** Published outcome of one evaluation. */
export interface StoredAvailabilityResult {
  status: PackageAvailabilityStatus;
  availableSubscriptions?: number;
  countClassification: SubscriptionCountClassification;
  evaluationLimit: number;
  upperBound?: number;
  reasonCode?: AvailabilityReason;
  inventoryMode: PackageAvailabilityInventoryMode;
  planningEndDateExclusive?: string;
  signals: AvailabilitySignals;
}

/**
 * Derived, rebuildable read model for one availability profile. It never holds
 * capacity: buckets stay the only inventory ledger and every value here can be
 * recomputed from them.
 */
export interface PackageAvailabilityProjection {
  communityId: string;
  packageId: string;
  packageRevision: number;
  visitWindowId: string;
  profileHash: string;
  planningStartDate: string;
  autoRenew: boolean;
  horizonMonths: number;
  allocationPolicyVersion: number;
  vendorScope: string[];
  /** Trusted Catalog snapshot the profile was derived from; lets workers recompute without Catalog. */
  requirements: PackageAvailabilityRequirements;
  result?: StoredAvailabilityResult;
  dependencyPoolIds: string[];
  sourceWatermarks: Record<string, PoolProvenance>;
  calculatedAt?: string;
  evaluationStartedAt?: string;
  projectionVersion: number;
  /** Incremented by every invalidation; a publish clears pending work only if it started at the current value. */
  invalidationSeq: number;
  publishedInvalidationSeq: number;
  workDueAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  attempts: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectionKey {
  communityId: string;
  planningStartDate: string;
  packageId: string;
  profileHash: string;
}

export const PUBLISH_OUTCOME = {
  PUBLISHED: 'published',
  PUBLISHED_STILL_DIRTY: 'publishedStillDirty',
  SUPERSEDED: 'superseded',
  LEASE_LOST: 'leaseLost',
  MISSING: 'missing',
} as const;
export type PublishOutcome = (typeof PUBLISH_OUTCOME)[keyof typeof PUBLISH_OUTCOME];

export interface PublishInput {
  result: StoredAvailabilityResult;
  dependencyPoolIds: string[];
  sourceWatermarks: Record<string, PoolProvenance>;
  evaluationStartedAt: string;
  calculatedAt: string;
  /** `invalidationSeq` observed before inventory was read. */
  observedSeq: number;
  /** Worker lease; on-demand publishes omit it and never touch lease fields. */
  leaseToken?: string;
  ttl: number;
}

function strip<T>(item: Record<string, unknown> | undefined | null): T | null {
  if (!item) return null;
  const copy = { ...item };
  for (const attribute of INTERNAL_ATTRIBUTES) delete copy[attribute];
  return copy as T;
}

export function projectionKeyOf(key: ProjectionKey): Key {
  return {
    PK: CapacityKeys.communityPk(key.communityId),
    SK: CapacityKeys.availabilityProjectionSk(key.planningStartDate, key.packageId, key.profileHash),
  };
}

function storageKey(key: Key): string {
  return `${key.PK}\u0000${key.SK}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PackageAvailabilityRepository extends CapacityInventoryRepository {
  protected async sendBatchGet(table: string, keys: Key[]): Promise<BatchGetCommandOutput> {
    return sendDoc<BatchGetCommandOutput>(ddbDocClient, new BatchGetCommand({ RequestItems: { [table]: { Keys: keys, ConsistentRead: true } } }));
  }

  /** BatchGet that retries UnprocessedKeys and fails loudly instead of silently dropping items. */
  private async batchGetAll(keys: readonly Key[]): Promise<Map<string, Record<string, unknown>>> {
    const found = new Map<string, Record<string, unknown>>();
    const table = this.getTableName();
    for (let index = 0; index < keys.length; index += BATCH_GET_SIZE) {
      let pending: Key[] = keys.slice(index, index + BATCH_GET_SIZE);
      for (let attempt = 1; pending.length > 0; attempt += 1) {
        if (attempt > BATCH_GET_ATTEMPTS) {
          throw new AvailabilityStoreUnavailableError(`BatchGet left ${pending.length} keys unprocessed`);
        }
        if (attempt > 1) await sleep(Math.min(25 * 2 ** (attempt - 2), 400));
        const result = await this.sendBatchGet(table, pending);
        for (const item of result.Responses?.[table] ?? []) {
          found.set(storageKey(item as Key), item);
        }
        pending = (result.UnprocessedKeys?.[table]?.Keys ?? []) as Key[];
      }
    }
    return found;
  }

  async batchGetProjections(keys: readonly ProjectionKey[]): Promise<Map<string, PackageAvailabilityProjection>> {
    const unique = new Map(keys.map((key) => [storageKey(projectionKeyOf(key)), projectionKeyOf(key)]));
    const items = await this.batchGetAll([...unique.values()]);
    const projections = new Map<string, PackageAvailabilityProjection>();
    for (const [key, item] of items) projections.set(key, strip<PackageAvailabilityProjection>(item)!);
    return projections;
  }

  projectionLookupKey(key: ProjectionKey): string {
    return storageKey(projectionKeyOf(key));
  }

  async getProjection(key: ProjectionKey): Promise<PackageAvailabilityProjection | null> {
    return strip<PackageAvailabilityProjection>(await this.get<Record<string, unknown>>(this.getTableName(), projectionKeyOf(key), { consistent: true }));
  }

  /** Current mutation watermark per pool (0 when a pool has never been mutated since tracking began). */
  async batchGetWatermarks(capacityPoolIds: readonly string[]): Promise<Map<string, number>> {
    const unique = [...new Set(capacityPoolIds)];
    const items = await this.batchGetAll(
      unique.map((id) => ({ PK: CapacityKeys.poolPk(id), SK: CapacityKeys.availabilityWatermarkSk() })),
    );
    const watermarks = new Map<string, number>(unique.map((id) => [id, 0]));
    for (const item of items.values()) {
      watermarks.set(String(item.capacityPoolId), Number(item.mutationVersion ?? 0));
    }
    return watermarks;
  }

  /** Monotonic per-pool counter advanced once per stream batch that changed feasibility inputs. */
  async bumpWatermark(capacityPoolId: string, nowIso: string): Promise<void> {
    const key = { PK: CapacityKeys.poolPk(capacityPoolId), SK: CapacityKeys.availabilityWatermarkSk() };
    const increment = () =>
      this.transact([
        {
          Update: {
            TableName: this.getTableName(),
            Key: key,
            UpdateExpression: 'SET mutationVersion = mutationVersion + :one, lastMutationAt = :now',
            ConditionExpression: 'attribute_exists(PK)',
            ExpressionAttributeValues: { ':one': 1, ':now': nowIso },
          },
        },
      ]);
    try {
      await increment();
      return;
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
    }
    try {
      await this.transact([
        {
          Put: {
            TableName: this.getTableName(),
            Item: {
              ...key,
              entityType: CAPACITY_ENTITY.AVAILABILITY_WATERMARK,
              schemaVersion: CAPACITY_SCHEMA_VERSION,
              capacityPoolId,
              mutationVersion: 1,
              lastMutationAt: nowIso,
            },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
      ]);
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      await increment();
    }
  }

  private workKeys(projection: Pick<PackageAvailabilityProjection, 'communityId'>, sk: string, dueAt: string) {
    const pk = CapacityKeys.communityPk(projection.communityId);
    return {
      GSI1PK: CapacityKeys.availabilityWorkGsiPk(availabilityWorkShard(storageKey({ PK: pk, SK: sk }), AVAILABILITY_WORK_SHARDS)),
      GSI1SK: CapacityKeys.availabilityWorkGsiSk(dueAt, projection.communityId, sk),
    };
  }

  /** Creates the projection shell exactly once, already queued so an interrupted evaluation is recovered by the worker. */
  async registerProjection(projection: PackageAvailabilityProjection, dueAt: string, ttl: number): Promise<boolean> {
    const key = projectionKeyOf(projection);
    try {
      await this.transact([
        {
          Put: {
            TableName: this.getTableName(),
            Item: {
              ...projection,
              ...key,
              ...this.workKeys(projection, key.SK, dueAt),
              workDueAt: dueAt,
              entityType: CAPACITY_ENTITY.PACKAGE_AVAILABILITY_PROJECTION,
              schemaVersion: CAPACITY_SCHEMA_VERSION,
              ttl,
            },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  /**
   * Queues recomputation. `invalidate` advances `invalidationSeq` so any evaluation
   * that started earlier cannot clear the work; refresh-ahead only queues. An
   * existing due time is kept, which coalesces bursts of mutations into one run.
   */
  async markDirty(key: ProjectionKey, dueAt: string, nowIso: string, invalidate: boolean): Promise<boolean> {
    const pk = projectionKeyOf(key);
    const work = this.workKeys(key, pk.SK, dueAt);
    try {
      await this.transact([
        {
          Update: {
            TableName: this.getTableName(),
            Key: pk,
            UpdateExpression: [
              'SET GSI1PK = :workPk',
              'GSI1SK = if_not_exists(GSI1SK, :workSk)',
              'workDueAt = if_not_exists(workDueAt, :due)',
              'updatedAt = :now',
              ...(invalidate ? ['invalidationSeq = invalidationSeq + :one'] : []),
            ].join(', '),
            ConditionExpression: 'attribute_exists(PK)',
            ExpressionAttributeValues: {
              ':workPk': work.GSI1PK,
              ':workSk': work.GSI1SK,
              ':due': dueAt,
              ':now': nowIso,
              ...(invalidate ? { ':one': 1 } : {}),
            },
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  /** Projections in a community whose planning start is on or after `fromDate` (bounded partition range). */
  async listCommunityProjections(communityId: string, fromDate: string): Promise<PackageAvailabilityProjection[]> {
    return this.collect<PackageAvailabilityProjection>(
      {
        KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.communityPk(communityId),
          ':from': CapacityKeys.availabilityProjectionFrom(fromDate),
          ':to': CapacityKeys.availabilityProjectionTo(),
        },
      },
      MAX_COMMUNITY_PROJECTIONS,
    ).then((items) => items.map((item) => strip<PackageAvailabilityProjection>(item as unknown as Record<string, unknown>)!));
  }

  /** One page of a community's projections from `fromDate`; callers follow `nextCursor` until exhausted. */
  async listCommunityProjectionsPage(
    communityId: string,
    fromDate: string,
    limit: number = PROJECTION_PAGE_SIZE,
    cursor?: string,
  ): Promise<Page<PackageAvailabilityProjection>> {
    const page = await this.page<PackageAvailabilityProjection>(
      {
        KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.communityPk(communityId),
          ':from': CapacityKeys.availabilityProjectionFrom(fromDate),
          ':to': CapacityKeys.availabilityProjectionTo(),
        },
      },
      limit,
      cursor,
    );
    return {
      items: page.items.map((item) => strip<PackageAvailabilityProjection>(item as unknown as Record<string, unknown>)!),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  /**
   * Due work across every shard plus the pre-sharding partition, merged in due
   * order. Each partition is read with the full limit so the earliest due items
   * win regardless of how work is spread.
   */
  async listDueWork(nowIso: string, limit: number): Promise<PackageAvailabilityProjection[]> {
    const partitions = [undefined, ...Array.from({ length: AVAILABILITY_WORK_SHARDS }, (_, shard) => shard)];
    const pages = await Promise.all(
      partitions.map((shard) =>
        this.page<Record<string, unknown>>(
          {
            IndexName: 'GSI1',
            KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK <= :to',
            ExpressionAttributeValues: { ':pk': CapacityKeys.availabilityWorkGsiPk(shard), ':to': `${nowIso}~` },
          },
          limit,
        ),
      ),
    );
    return pages
      .flatMap((page) => page.items)
      .map((item) => ({ item, due: String(item.workDueAt ?? '') }))
      .sort((left, right) => (left.due < right.due ? -1 : left.due > right.due ? 1 : 0))
      .slice(0, limit)
      .map(({ item }) => strip<PackageAvailabilityProjection>(item)!);
  }

  // ---------------------------------------------------------------------------
  // Durable invalidation fan-out
  // ---------------------------------------------------------------------------

  private fanOutKey(communityId: string, taskId: string): Key {
    return { PK: CapacityKeys.communityPk(communityId), SK: CapacityKeys.availabilityFanOutSk(taskId) };
  }

  async createFanOutTask(task: AvailabilityFanOutTask, ttl: number): Promise<void> {
    await this.transact([
      {
        Put: {
          TableName: this.getTableName(),
          Item: {
            ...task,
            ...this.fanOutKey(task.communityId, task.taskId),
            GSI1PK: CapacityKeys.availabilityFanOutGsiPk(),
            GSI1SK: CapacityKeys.availabilityFanOutGsiSk(task.dueAt, task.communityId, task.taskId),
            entityType: CAPACITY_ENTITY.AVAILABILITY_FANOUT_TASK,
            schemaVersion: CAPACITY_SCHEMA_VERSION,
            ttl,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
    ]);
  }

  async listDueFanOutTasks(nowIso: string, limit: number): Promise<AvailabilityFanOutTask[]> {
    const page = await this.page<AvailabilityFanOutTask>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK <= :to',
        ExpressionAttributeValues: { ':pk': CapacityKeys.availabilityFanOutGsiPk(), ':to': `${nowIso}~` },
      },
      limit,
    );
    return page.items.map((item) => strip<AvailabilityFanOutTask>(item as unknown as Record<string, unknown>)!);
  }

  async getFanOutTask(communityId: string, taskId: string): Promise<AvailabilityFanOutTask | null> {
    return strip<AvailabilityFanOutTask>(await this.get<Record<string, unknown>>(this.getTableName(), this.fanOutKey(communityId, taskId), { consistent: true }));
  }

  async claimFanOutLease(task: Pick<AvailabilityFanOutTask, 'communityId' | 'taskId'>, token: string, nowIso: string, leaseExpiresAt: string): Promise<boolean> {
    try {
      await this.transact([
        {
          Update: {
            TableName: this.getTableName(),
            Key: this.fanOutKey(task.communityId, task.taskId),
            UpdateExpression: 'SET leaseToken = :token, leaseExpiresAt = :expires, attempts = attempts + :one, updatedAt = :now',
            ConditionExpression: 'attribute_exists(GSI1PK) AND (attribute_not_exists(leaseExpiresAt) OR leaseExpiresAt < :now)',
            ExpressionAttributeValues: { ':token': token, ':expires': leaseExpiresAt, ':one': 1, ':now': nowIso },
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  /** Persists progress under the lease; false when the lease was lost and the caller must stop. */
  async checkpointFanOut(
    task: Pick<AvailabilityFanOutTask, 'communityId' | 'taskId'>,
    token: string,
    progress: { cursor: string; pagesProcessed: number; invalidated: number },
    nowIso: string,
  ): Promise<boolean> {
    try {
      await this.transact([
        {
          Update: {
            TableName: this.getTableName(),
            Key: this.fanOutKey(task.communityId, task.taskId),
            UpdateExpression: 'SET #cursor = :cursor, pagesProcessed = :pages, invalidated = :invalidated, attempts = :zero, updatedAt = :now',
            ConditionExpression: 'leaseToken = :token',
            ExpressionAttributeNames: { '#cursor': 'cursor' },
            ExpressionAttributeValues: {
              ':cursor': progress.cursor,
              ':pages': progress.pagesProcessed,
              ':invalidated': progress.invalidated,
              ':zero': 0,
              ':now': nowIso,
              ':token': token,
            },
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  async completeFanOut(task: Pick<AvailabilityFanOutTask, 'communityId' | 'taskId'>, token: string): Promise<boolean> {
    try {
      await this.transact([
        {
          Delete: {
            TableName: this.getTableName(),
            Key: this.fanOutKey(task.communityId, task.taskId),
            ConditionExpression: 'leaseToken = :token',
            ExpressionAttributeValues: { ':token': token },
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  async recordFanOutFailure(task: AvailabilityFanOutTask, token: string, message: string, nextDueAt: string, nowIso: string): Promise<boolean> {
    try {
      await this.transact([
        {
          Update: {
            TableName: this.getTableName(),
            Key: this.fanOutKey(task.communityId, task.taskId),
            UpdateExpression: 'SET lastError = :error, GSI1SK = :workSk, dueAt = :due, updatedAt = :now REMOVE leaseToken, leaseExpiresAt',
            ConditionExpression: 'leaseToken = :token',
            ExpressionAttributeValues: {
              ':error': message.slice(0, 500),
              ':workSk': CapacityKeys.availabilityFanOutGsiSk(nextDueAt, task.communityId, task.taskId),
              ':due': nextDueAt,
              ':now': nowIso,
              ':token': token,
            },
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Community registry and reconciliation cursor
  // ---------------------------------------------------------------------------

  /** Idempotent; returns true only for the first registration of a community. */
  /** Advisory read of the Phase 6 activation registry; checkout re-checks inside its hold transaction. */
  async getCommunitySalesEngine(communityId: string): Promise<'legacy' | 'v2' | 'closed'> {
    const pointer = await this.getItem<{ scopeId: string }>(
      { PK: CapacityKeys.activationCommunityPk(communityId), SK: CapacityKeys.activationMetaSk() },
      false,
    );
    if (!pointer) return 'legacy';
    const scope = await this.getItem<{ salesEngine?: 'legacy' | 'v2' | 'closed' }>(
      { PK: CapacityKeys.activationScopePk(pointer.scopeId), SK: CapacityKeys.activationMetaSk() },
      false,
    );
    return scope?.salesEngine ?? 'closed';
  }

  async registerCommunity(communityId: string, nowIso: string): Promise<boolean> {
    try {
      await this.transact([
        {
          Put: {
            TableName: this.getTableName(),
            Item: {
              PK: CapacityKeys.availabilityCommunityRegistryPk(),
              SK: CapacityKeys.availabilityCommunityRegistrySk(communityId),
              entityType: CAPACITY_ENTITY.AVAILABILITY_COMMUNITY,
              schemaVersion: CAPACITY_SCHEMA_VERSION,
              communityId,
              registeredAt: nowIso,
            },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  async listRegisteredCommunities(limit: number, afterCommunityId?: string): Promise<string[]> {
    const page = await this.page<{ communityId: string }>(
      {
        KeyConditionExpression: 'PK = :pk AND SK > :after',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.availabilityCommunityRegistryPk(),
          ':after': afterCommunityId ? CapacityKeys.availabilityCommunityRegistrySk(afterCommunityId) : 'COMMUNITY#',
        },
      },
      limit,
    );
    return page.items.map((item) => item.communityId);
  }

  async getReconcileCursor(): Promise<{ cursor: ReconcileCursor; version: number } | null> {
    const item = await this.get<Record<string, unknown>>(
      this.getTableName(),
      { PK: CapacityKeys.availabilityCommunityRegistryPk(), SK: CapacityKeys.availabilityReconcileCursorSk() },
      { consistent: true },
    );
    if (!item) return null;
    const version = Number(item.version ?? 0);
    const cursor = strip<ReconcileCursor & { version?: number }>(item)!;
    delete cursor.version;
    return { cursor, version };
  }

  /** Optimistic write; false when another sweep advanced the cursor first. */
  async putReconcileCursor(cursor: ReconcileCursor, expectedVersion: number | null): Promise<boolean> {
    try {
      await this.transact([
        {
          Put: {
            TableName: this.getTableName(),
            Item: {
              ...cursor,
              PK: CapacityKeys.availabilityCommunityRegistryPk(),
              SK: CapacityKeys.availabilityReconcileCursorSk(),
              entityType: CAPACITY_ENTITY.AVAILABILITY_RECONCILE_CURSOR,
              schemaVersion: CAPACITY_SCHEMA_VERSION,
              version: (expectedVersion ?? 0) + 1,
            },
            ...(expectedVersion === null
              ? { ConditionExpression: 'attribute_not_exists(PK)' }
              : {
                  ConditionExpression: '#version = :expected',
                  ExpressionAttributeNames: { '#version': 'version' },
                  ExpressionAttributeValues: { ':expected': expectedVersion },
                }),
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  /** Lease for one worker; an expired lease is taken over, which recovers interrupted runs. */
  async claimLease(key: ProjectionKey, token: string, nowIso: string, leaseExpiresAt: string): Promise<boolean> {
    try {
      await this.transact([
        {
          Update: {
            TableName: this.getTableName(),
            Key: projectionKeyOf(key),
            UpdateExpression: 'SET leaseToken = :token, leaseExpiresAt = :expires, attempts = attempts + :one, updatedAt = :now',
            ConditionExpression: 'attribute_exists(GSI1PK) AND (attribute_not_exists(leaseExpiresAt) OR leaseExpiresAt < :now)',
            ExpressionAttributeValues: { ':token': token, ':expires': leaseExpiresAt, ':one': 1, ':now': nowIso },
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  private publishAction(key: ProjectionKey, input: PublishInput, clearWork: boolean): Record<string, Record<string, unknown>> {
    const set = [
      'SET #result = :result',
      'dependencyPoolIds = :deps',
      'sourceWatermarks = :marks',
      'evaluationStartedAt = :started',
      'calculatedAt = :calculated',
      'publishedInvalidationSeq = :seq',
      'projectionVersion = projectionVersion + :one',
      'updatedAt = :calculated',
      '#ttl = :ttl',
      ...(input.leaseToken ? ['attempts = :zero'] : []),
    ];
    const remove = [
      ...(clearWork ? ['GSI1PK', 'GSI1SK', 'workDueAt'] : []),
      ...(input.leaseToken ? ['leaseToken', 'leaseExpiresAt', 'lastError'] : []),
    ];
    const conditions = [
      'attribute_exists(PK)',
      '(attribute_not_exists(evaluationStartedAt) OR evaluationStartedAt <= :started)',
      ...(clearWork ? ['invalidationSeq = :seq'] : []),
      ...(input.leaseToken ? ['leaseToken = :token'] : []),
    ];
    return {
      Update: {
        TableName: this.getTableName(),
        Key: projectionKeyOf(key),
        UpdateExpression: `${set.join(', ')}${remove.length > 0 ? ` REMOVE ${remove.join(', ')}` : ''}`,
        ConditionExpression: conditions.join(' AND '),
        ExpressionAttributeNames: { '#result': 'result', '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':result': input.result,
          ':deps': input.dependencyPoolIds,
          ':marks': input.sourceWatermarks,
          ':started': input.evaluationStartedAt,
          ':calculated': input.calculatedAt,
          ':seq': input.observedSeq,
          ':one': 1,
          ':ttl': input.ttl,
          ...(input.leaseToken ? { ':zero': 0, ':token': input.leaseToken } : {}),
        },
      },
    };
  }

  /**
   * Fenced publish. An older evaluation never overwrites a newer one
   * (`evaluationStartedAt`), a worker whose lease was taken over is dropped, and
   * pending work is cleared only when no invalidation arrived after the
   * evaluation began; otherwise the result is published and stays queued.
   */
  async publish(key: ProjectionKey, input: PublishInput): Promise<PublishOutcome> {
    try {
      await this.transact([this.publishAction(key, input, true)]);
      return PUBLISH_OUTCOME.PUBLISHED;
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
    }
    const current = await this.getProjection(key);
    if (!current) return PUBLISH_OUTCOME.MISSING;
    if (input.leaseToken && current.leaseToken !== input.leaseToken) return PUBLISH_OUTCOME.LEASE_LOST;
    if (current.evaluationStartedAt && current.evaluationStartedAt > input.evaluationStartedAt) return PUBLISH_OUTCOME.SUPERSEDED;
    try {
      await this.transact([this.publishAction(key, input, false)]);
      return PUBLISH_OUTCOME.PUBLISHED_STILL_DIRTY;
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      const latest = await this.getProjection(key);
      if (!latest) return PUBLISH_OUTCOME.MISSING;
      if (input.leaseToken && latest.leaseToken !== input.leaseToken) return PUBLISH_OUTCOME.LEASE_LOST;
      return PUBLISH_OUTCOME.SUPERSEDED;
    }
  }

  /** Releases a failed worker's lease and reschedules with backoff. */
  async recordFailure(key: ProjectionKey, token: string, message: string, nextDueAt: string, nowIso: string): Promise<boolean> {
    const pk = projectionKeyOf(key);
    try {
      await this.transact([
        {
          Update: {
            TableName: this.getTableName(),
            Key: pk,
            UpdateExpression: 'SET lastError = :error, GSI1SK = :workSk, workDueAt = :due, updatedAt = :now REMOVE leaseToken, leaseExpiresAt',
            ConditionExpression: 'leaseToken = :token AND attribute_exists(GSI1PK)',
            ExpressionAttributeValues: {
              ':error': message.slice(0, 500),
              ':workSk': CapacityKeys.availabilityWorkGsiSk(nextDueAt, key.communityId, pk.SK),
              ':due': nextDueAt,
              ':now': nowIso,
              ':token': token,
            },
          },
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }
}

let repository: PackageAvailabilityRepository | undefined;

export function getPackageAvailabilityRepository(): PackageAvailabilityRepository {
  repository ??= new PackageAvailabilityRepository();
  return repository;
}
