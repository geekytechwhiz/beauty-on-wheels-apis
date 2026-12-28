import { BaseRepository, ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig } from '../config';
import { CAPACITY_ENTITY, CAPACITY_SCHEMA_VERSION, CONFLICT_STATUS, GENERATION_STATUS } from '../domain/constants';
import type { BucketChange, CapacityBucket } from '../domain/capacity-bucket';
import { CapacityKeys, monthOf } from '../domain/keys';
import type {
  CapacityAdjustment,
  CapacityCommitmentState,
  CapacityConflict,
  CapacityGenerationChunk,
  CapacityGenerationJob,
  CapacityPool,
  CapacityPoolContributor,
  CapacitySupplySnapshot,
  CommercialUsage,
} from '../domain/records';

type Key = { PK: string; SK: string };
type Item<T> = T & Key & { entityType: string; schemaVersion: number; GSI1PK?: string; GSI1SK?: string };
export type TransactAction = Record<string, Record<string, unknown>>;

const INTERNAL_ATTRIBUTES = ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'entityType', 'schemaVersion'] as const;

/** Records whose domain model owns `schemaVersion` (it is part of their checksum) keep it on read. */
export const DOMAIN_SCHEMA_VERSION = { keepSchemaVersion: true } as const;

interface StripOptions {
  keepSchemaVersion?: boolean;
}

function strip<T>(item: Record<string, unknown> | null | undefined, options: StripOptions = {}): T | null {
  if (!item) return null;
  const copy = { ...item };
  for (const attribute of INTERNAL_ATTRIBUTES) {
    if (attribute === 'schemaVersion' && options.keepSchemaVersion) continue;
    delete copy[attribute];
  }
  return copy as T;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
}

export function encodeCursor(key: Record<string, unknown> | undefined): string | undefined {
  return key ? Buffer.from(JSON.stringify(key), 'utf8').toString('base64url') : undefined;
}

export function decodeCursor(cursor: string | undefined): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new InvalidCursorError();
}

export class InvalidCursorError extends Error {
  constructor() {
    super('Invalid pagination cursor');
    this.name = 'InvalidCursorError';
  }
}

function versionCondition(expectedVersion: number | null): {
  ConditionExpression: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
} {
  if (expectedVersion === null) return { ConditionExpression: 'attribute_not_exists(PK)' };
  return {
    ConditionExpression: '#version = :expectedVersion',
    ExpressionAttributeNames: { '#version': 'version' },
    ExpressionAttributeValues: { ':expectedVersion': expectedVersion },
  };
}

export class CapacityInventoryRepository extends BaseRepository {
  public getTableName(): string {
    return capacityInventoryConfig().tableName;
  }

  // ---------------------------------------------------------------------------
  // Generic helpers
  // ---------------------------------------------------------------------------

  async transact(actions: TransactAction[]): Promise<void> {
    if (actions.length === 0) return;
    await this.transactWrite({ TransactItems: actions as never });
  }

  protected conditionalPut(item: Record<string, unknown>, expectedVersion: number | null): TransactAction {
    return { Put: { TableName: this.getTableName(), Item: item, ...versionCondition(expectedVersion) } };
  }

  protected async getItem<T>(key: Key, consistent = true, options: StripOptions = {}): Promise<T | null> {
    return strip<T>(await this.get<Record<string, unknown>>(this.getTableName(), key, { consistent }), options);
  }

  protected async page<T>(
    params: Record<string, unknown>,
    limit: number,
    cursor?: string,
    options: StripOptions = {},
  ): Promise<Page<T>> {
    const result = await this.queryPage<Record<string, unknown>>({
      TableName: this.getTableName(),
      Limit: limit,
      ExclusiveStartKey: decodeCursor(cursor) as never,
      ...params,
    } as never);
    return {
      items: result.items.map((item) => strip<T>(item, options) as T),
      nextCursor: encodeCursor(result.lastEvaluatedKey),
    };
  }

  /** Bounded paging over one partition (`maxItems` guards against unbounded reads). */
  protected async collect<T>(params: Record<string, unknown>, maxItems: number): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    do {
      const result = await this.page<T>(params, Math.min(500, maxItems - items.length), cursor);
      items.push(...result.items);
      cursor = result.nextCursor;
    } while (cursor && items.length < maxItems);
    if (cursor) throw new Error(`Capacity query exceeded ${maxItems} items`);
    return items;
  }

  // ---------------------------------------------------------------------------
  // Pools and pointers
  // ---------------------------------------------------------------------------

  poolItem(pool: CapacityPool): Item<CapacityPool> {
    return {
      ...pool,
      PK: CapacityKeys.poolPk(pool.capacityPoolId),
      SK: CapacityKeys.poolMetaSk(),
      entityType: CAPACITY_ENTITY.POOL,
      schemaVersion: CAPACITY_SCHEMA_VERSION,
      ...(pool.nextHorizonCheckAt
        ? {
            GSI1PK: CapacityKeys.horizonGsiPk(),
            GSI1SK: CapacityKeys.horizonGsiSk(pool.nextHorizonCheckAt, pool.capacityPoolId),
          }
        : {}),
    };
  }

  poolPutAction(pool: CapacityPool, expectedVersion: number | null): TransactAction {
    return this.conditionalPut({ ...this.poolItem(pool) }, expectedVersion);
  }

  poolFenceAction(capacityPoolId: string, revision: number): TransactAction {
    return {
      ConditionCheck: {
        TableName: this.getTableName(),
        Key: { PK: CapacityKeys.poolPk(capacityPoolId), SK: CapacityKeys.poolMetaSk() },
        ConditionExpression: 'desiredInventoryRevision = :revision',
        ExpressionAttributeValues: { ':revision': revision },
      },
    };
  }

  async getPool(capacityPoolId: string): Promise<CapacityPool | null> {
    return this.getItem<CapacityPool>({ PK: CapacityKeys.poolPk(capacityPoolId), SK: CapacityKeys.poolMetaSk() });
  }

  async batchGetPools(capacityPoolIds: readonly string[]): Promise<CapacityPool[]> {
    const pools: CapacityPool[] = [];
    for (let index = 0; index < capacityPoolIds.length; index += 100) {
      const keys = capacityPoolIds
        .slice(index, index + 100)
        .map((id) => ({ PK: CapacityKeys.poolPk(id), SK: CapacityKeys.poolMetaSk() }));
      const items = await this.batchGet<Record<string, unknown>>({
        RequestItems: { [this.getTableName()]: { Keys: keys, ConsistentRead: true } },
      });
      pools.push(...items.map((item) => strip<CapacityPool>(item) as CapacityPool));
    }
    return pools.sort((left, right) => (left.capacityPoolId < right.capacityPoolId ? -1 : 1));
  }

  /** Pool control record plus community/vendor pointers, created together exactly once. */
  async createPool(pool: CapacityPool): Promise<boolean> {
    const pointer = (pk: string) => ({
      PK: pk,
      SK: CapacityKeys.poolPointerSk(pool.capacityPoolId),
      entityType: CAPACITY_ENTITY.POOL_POINTER,
      schemaVersion: CAPACITY_SCHEMA_VERSION,
      capacityPoolId: pool.capacityPoolId,
      vendorId: pool.vendorId,
      communityId: pool.communityId,
      createdAt: pool.createdAt,
    });
    try {
      await this.transact([
        this.poolPutAction(pool, null),
        { Put: { TableName: this.getTableName(), Item: pointer(CapacityKeys.communityPk(pool.communityId)) } },
        { Put: { TableName: this.getTableName(), Item: pointer(CapacityKeys.vendorPk(pool.vendorId)) } },
      ]);
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  async listPoolIdsForCommunity(communityId: string, limit: number, cursor?: string): Promise<Page<string>> {
    return this.poolPointers(CapacityKeys.communityPk(communityId), limit, cursor);
  }

  async listPoolIdsForVendor(vendorId: string, limit: number, cursor?: string): Promise<Page<string>> {
    return this.poolPointers(CapacityKeys.vendorPk(vendorId), limit, cursor);
  }

  private async poolPointers(pk: string, limit: number, cursor?: string): Promise<Page<string>> {
    const page = await this.page<{ capacityPoolId: string }>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': pk, ':prefix': CapacityKeys.poolPointerPrefix() },
      },
      limit,
      cursor,
    );
    return { items: page.items.map((item) => item.capacityPoolId), nextCursor: page.nextCursor };
  }

  async listPoolsDueForHorizon(nowIso: string, limit: number): Promise<CapacityPool[]> {
    const page = await this.page<CapacityPool>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK <= :to',
        ExpressionAttributeValues: { ':pk': CapacityKeys.horizonGsiPk(), ':to': `${nowIso}#~` },
      },
      limit,
    );
    return page.items;
  }

  // ---------------------------------------------------------------------------
  // Commitment state, snapshots, contributors
  // ---------------------------------------------------------------------------

  async getCommitmentState(commitmentId: string): Promise<CapacityCommitmentState | null> {
    return this.getItem<CapacityCommitmentState>({
      PK: CapacityKeys.commitmentPk(commitmentId),
      SK: CapacityKeys.commitmentStateSk(),
    });
  }

  commitmentStatePutAction(state: CapacityCommitmentState, expectedVersion: number | null): TransactAction {
    const pending = state.appliedVersion < state.desiredVersion;
    return this.conditionalPut(
      {
        ...state,
        PK: CapacityKeys.commitmentPk(state.commitmentId),
        SK: CapacityKeys.commitmentStateSk(),
        entityType: CAPACITY_ENTITY.COMMITMENT_STATE,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
        ...(pending
          ? {
              GSI1PK: CapacityKeys.pendingCommitmentGsiPk(),
              GSI1SK: CapacityKeys.pendingCommitmentGsiSk(state.updatedAt, state.commitmentId),
            }
          : {}),
      },
      expectedVersion,
    );
  }

  async getSnapshot(commitmentId: string, commitmentVersion: number): Promise<CapacitySupplySnapshot | null> {
    return this.getItem<CapacitySupplySnapshot>({
      PK: CapacityKeys.commitmentPk(commitmentId),
      SK: CapacityKeys.supplySk(commitmentVersion),
    });
  }

  /**
   * Snapshots are immutable. Returns the stored snapshot when this version was
   * already recorded (the caller compares checksums), or null when created now.
   */
  async putSnapshotIfAbsent(snapshot: CapacitySupplySnapshot): Promise<CapacitySupplySnapshot | null> {
    try {
      await this.transact([
        this.conditionalPut(
          {
            ...snapshot,
            PK: CapacityKeys.commitmentPk(snapshot.commitmentId),
            SK: CapacityKeys.supplySk(snapshot.commitmentVersion),
            entityType: CAPACITY_ENTITY.SUPPLY_SNAPSHOT,
            schemaVersion: CAPACITY_SCHEMA_VERSION,
          },
          null,
        ),
      ]);
      return null;
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      const existing = await this.getSnapshot(snapshot.commitmentId, snapshot.commitmentVersion);
      if (!existing) throw error;
      return existing;
    }
  }

  async listPendingCommitmentStates(limit: number): Promise<CapacityCommitmentState[]> {
    const page = await this.page<CapacityCommitmentState>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': CapacityKeys.pendingCommitmentGsiPk() },
      },
      limit,
    );
    return page.items;
  }

  contributorPutAction(contributor: CapacityPoolContributor, expectedVersion: number | null): TransactAction {
    return this.conditionalPut(
      {
        ...contributor,
        PK: CapacityKeys.poolPk(contributor.capacityPoolId),
        SK: CapacityKeys.contributorSk(contributor.commitmentId),
        entityType: CAPACITY_ENTITY.CONTRIBUTOR,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
      },
      expectedVersion,
    );
  }

  async getContributor(capacityPoolId: string, commitmentId: string): Promise<CapacityPoolContributor | null> {
    return this.getItem<CapacityPoolContributor>({
      PK: CapacityKeys.poolPk(capacityPoolId),
      SK: CapacityKeys.contributorSk(commitmentId),
    });
  }

  async listContributors(capacityPoolId: string): Promise<CapacityPoolContributor[]> {
    return this.collect<CapacityPoolContributor>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.poolPk(capacityPoolId),
          ':prefix': CapacityKeys.contributorPrefix(),
        },
        ConsistentRead: true,
      },
      1_000,
    );
  }

  // ---------------------------------------------------------------------------
  // Generation jobs and checkpoints
  // ---------------------------------------------------------------------------

  jobPutAction(job: CapacityGenerationJob, expectedVersion: number | null): TransactAction {
    const active = !(
      [
        GENERATION_STATUS.READY,
        GENERATION_STATUS.SUPERSEDED,
        GENERATION_STATUS.FAILED_PERMANENT,
        GENERATION_STATUS.RECONCILIATION_REQUIRED,
      ] as string[]
    ).includes(job.status);
    const attention =
      job.status === GENERATION_STATUS.FAILED_PERMANENT || job.status === GENERATION_STATUS.RECONCILIATION_REQUIRED;
    return this.conditionalPut(
      {
        ...job,
        PK: CapacityKeys.poolPk(job.capacityPoolId),
        SK: CapacityKeys.generationSk(job.revision),
        entityType: CAPACITY_ENTITY.GENERATION_JOB,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
        ...(active
          ? {
              GSI1PK: CapacityKeys.generationWorkGsiPk(),
              GSI1SK: CapacityKeys.generationWorkGsiSk(job.nextAttemptAt, job.capacityPoolId, job.revision),
            }
          : attention
            ? {
                GSI1PK: CapacityKeys.generationAttentionGsiPk(),
                GSI1SK: CapacityKeys.generationWorkGsiSk(job.updatedAt, job.capacityPoolId, job.revision),
              }
            : {}),
      },
      expectedVersion,
    );
  }

  jobLeaseFenceAction(capacityPoolId: string, revision: number, leaseToken: string): TransactAction {
    return {
      ConditionCheck: {
        TableName: this.getTableName(),
        Key: { PK: CapacityKeys.poolPk(capacityPoolId), SK: CapacityKeys.generationSk(revision) },
        ConditionExpression: 'leaseToken = :leaseToken',
        ExpressionAttributeValues: { ':leaseToken': leaseToken },
      },
    };
  }

  async getJob(capacityPoolId: string, revision: number): Promise<CapacityGenerationJob | null> {
    return this.getItem<CapacityGenerationJob>({
      PK: CapacityKeys.poolPk(capacityPoolId),
      SK: CapacityKeys.generationSk(revision),
    });
  }

  async listRecentJobs(capacityPoolId: string, limit: number): Promise<CapacityGenerationJob[]> {
    const page = await this.page<CapacityGenerationJob>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.poolPk(capacityPoolId),
          ':prefix': CapacityKeys.generationPrefix(),
        },
        ScanIndexForward: false,
        ConsistentRead: true,
      },
      limit,
    );
    return page.items;
  }

  async listDueJobs(nowIso: string, limit: number): Promise<CapacityGenerationJob[]> {
    const page = await this.page<CapacityGenerationJob>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK <= :to',
        ExpressionAttributeValues: { ':pk': CapacityKeys.generationWorkGsiPk(), ':to': `${nowIso}#~` },
      },
      limit,
    );
    return page.items;
  }

  async listAttentionJobs(limit: number): Promise<CapacityGenerationJob[]> {
    const page = await this.page<CapacityGenerationJob>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': CapacityKeys.generationAttentionGsiPk() },
      },
      limit,
    );
    return page.items;
  }

  chunkPutAction(chunk: CapacityGenerationChunk): TransactAction {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          ...chunk,
          PK: CapacityKeys.chunkPk(chunk.capacityPoolId, chunk.revision),
          SK: CapacityKeys.chunkSk(chunk.month),
          entityType: CAPACITY_ENTITY.GENERATION_CHUNK,
          schemaVersion: CAPACITY_SCHEMA_VERSION,
        },
      },
    };
  }

  async listChunks(capacityPoolId: string, revision: number): Promise<CapacityGenerationChunk[]> {
    return this.collect<CapacityGenerationChunk>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': CapacityKeys.chunkPk(capacityPoolId, revision), ':prefix': 'CHUNK#' },
        ConsistentRead: true,
      },
      100,
    );
  }

  // ---------------------------------------------------------------------------
  // Buckets and adjustments
  // ---------------------------------------------------------------------------

  bucketItem(bucket: CapacityBucket): Record<string, unknown> {
    const sk = CapacityKeys.bucketSk(bucket.date, bucket.crewId, bucket.blockId);
    return {
      ...bucket,
      PK: CapacityKeys.bucketPk(bucket.capacityPoolId, monthOf(bucket.date)),
      SK: sk,
      entityType: CAPACITY_ENTITY.BUCKET,
      schemaVersion: CAPACITY_SCHEMA_VERSION,
      ...(bucket.deficitMinutes > 0
        ? {
            GSI1PK: CapacityKeys.overcommittedGsiPk(),
            GSI1SK: CapacityKeys.overcommittedGsiSk(bucket.date, bucket.capacityPoolId, sk),
          }
        : {}),
    };
  }

  /** Bucket write (optimistic on the stored version) plus its adjustment history row. */
  bucketChangeActions(change: BucketChange, revision: number): TransactAction[] {
    const expectedVersion = change.previous ? change.previous.version : null;
    const next = { ...change.next, version: (change.previous?.version ?? 0) + 1 };
    const adjustment: CapacityAdjustment = {
      capacityPoolId: next.capacityPoolId,
      date: next.date,
      crewId: next.crewId,
      blockId: next.blockId,
      revision,
      kind: change.kind,
      previousSellableMinutes: change.previous?.sellableMinutes ?? 0,
      sellableMinutes: next.sellableMinutes,
      heldMinutes: next.heldMinutes,
      soldMinutes: next.soldMinutes,
      deficitMinutes: next.deficitMinutes,
      commitmentId: next.commitmentId,
      commitmentVersion: next.commitmentVersion,
      recordedAt: next.updatedAt,
    };
    return [
      this.conditionalPut(this.bucketItem(next), expectedVersion),
      {
        Put: {
          TableName: this.getTableName(),
          Item: {
            ...adjustment,
            PK: CapacityKeys.bucketPk(next.capacityPoolId, monthOf(next.date)),
            SK: CapacityKeys.adjustmentSk(next.date, revision, next.crewId, next.blockId),
            entityType: CAPACITY_ENTITY.ADJUSTMENT,
            schemaVersion: CAPACITY_SCHEMA_VERSION,
          },
        },
      },
    ];
  }

  /** Buckets in one month partition between two dates (inclusive). */
  async listBuckets(capacityPoolId: string, month: string, from: string, to: string): Promise<CapacityBucket[]> {
    const items = await this.collect<CapacityBucket & { blockId?: string }>(
      {
        KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.bucketPk(capacityPoolId, month),
          ':from': CapacityKeys.bucketDateFrom(from),
          ':to': CapacityKeys.bucketDateTo(to),
        },
        ConsistentRead: true,
      },
      20_000,
    );
    return items;
  }

  /** Visits sold per date and commitment in one month partition. */
  async listCommercialUsage(capacityPoolId: string, month: string, from: string, to: string): Promise<CommercialUsage[]> {
    return this.collect<CommercialUsage>(
      {
        KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.bucketPk(capacityPoolId, month),
          ':from': CapacityKeys.commercialUsageFrom(from),
          ':to': CapacityKeys.commercialUsageTo(to),
        },
        ConsistentRead: true,
      },
      5_000,
    );
  }

  async listOvercommittedBuckets(limit: number, cursor?: string): Promise<Page<CapacityBucket>> {
    return this.page<CapacityBucket>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': CapacityKeys.overcommittedGsiPk() },
      },
      limit,
      cursor,
    );
  }

  // ---------------------------------------------------------------------------
  // Conflicts
  // ---------------------------------------------------------------------------

  conflictPutAction(conflict: CapacityConflict, expectedVersion: number | null): TransactAction {
    return this.conditionalPut(
      {
        ...conflict,
        PK: CapacityKeys.poolPk(conflict.capacityPoolId),
        SK: CapacityKeys.conflictSk(conflict.conflictId),
        entityType: CAPACITY_ENTITY.CONFLICT,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
        ...(conflict.status !== CONFLICT_STATUS.RESOLVED
          ? {
              GSI1PK: CapacityKeys.conflictGsiPk(),
              GSI1SK: CapacityKeys.conflictGsiSk(conflict.detectedAt, conflict.capacityPoolId, conflict.conflictId),
            }
          : {}),
      },
      expectedVersion,
    );
  }

  async getConflict(capacityPoolId: string, conflictId: string): Promise<CapacityConflict | null> {
    return this.getItem<CapacityConflict>({
      PK: CapacityKeys.poolPk(capacityPoolId),
      SK: CapacityKeys.conflictSk(conflictId),
    });
  }

  async listPoolConflicts(capacityPoolId: string, limit: number, cursor?: string): Promise<Page<CapacityConflict>> {
    return this.page<CapacityConflict>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': CapacityKeys.poolPk(capacityPoolId),
          ':prefix': CapacityKeys.conflictPrefix(),
        },
      },
      limit,
      cursor,
    );
  }

  async listOpenConflicts(limit: number, cursor?: string): Promise<Page<CapacityConflict>> {
    return this.page<CapacityConflict>(
      {
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': CapacityKeys.conflictGsiPk() },
      },
      limit,
      cursor,
    );
  }
}

let repository: CapacityInventoryRepository | undefined;

export function getCapacityInventoryRepository(): CapacityInventoryRepository {
  repository ??= new CapacityInventoryRepository();
  return repository;
}
