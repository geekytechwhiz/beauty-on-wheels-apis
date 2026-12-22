import { GSI1_INDEX } from '../../domain/constants';
import { AvailabilityKeyBuilder } from '../../domain/keys';
import type {
  ActivationHistoryEntry,
  CapacityActivationScope,
  PoolActivationFence,
} from '../domain/activation';
import { CAPACITY_ENTITY, CAPACITY_SCHEMA_VERSION } from '../domain/constants';
import { CapacityKeys } from '../domain/keys';
import type { MigrationFinding, LegacyObligation, ObligationDisposition } from '../domain/legacy-migration';
import type { TransactAction } from './capacity-inventory.repository';
import { CapacityReservationRepository } from './capacity-reservation.repository';

export const MIGRATION_RUN_STATUS = {
  ASSESSED: 'assessed',
  BLOCKED: 'blocked',
  MIGRATING: 'migrating',
  RECONCILING: 'reconciling',
  VERIFIED: 'verified',
  RECONCILIATION_REQUIRED: 'reconciliationRequired',
  FAILED: 'failed',
} as const;
export type MigrationRunStatus = (typeof MIGRATION_RUN_STATUS)[keyof typeof MIGRATION_RUN_STATUS];

export const MIGRATION_OBLIGATION_STATUS = {
  PENDING: 'pending',
  MIGRATED: 'migrated',
  PRESERVED: 'preserved',
  EXCEPTION: 'exception',
} as const;
export type MigrationObligationStatus = (typeof MIGRATION_OBLIGATION_STATUS)[keyof typeof MIGRATION_OBLIGATION_STATUS];

export interface MigrationRun {
  migrationId: string;
  scopeId: string;
  communityIds: string[];
  sourceSnapshotId: string;
  /** Source export boundary; obligations created after it are not covered. */
  sourceWatermark: string;
  policyVersion: number;
  status: MigrationRunStatus;
  expectedObligations: number;
  migrateObligations: number;
  preservedObligations: number;
  exceptionObligations: number;
  blockingFindings: number;
  unknownPayments: number;
  expectedCrewMinutes: number;
  migratedObligations: number;
  migratedCrewMinutes: number;
  deficitMinutes: number;
  /** Next obligation ordinal to apply (obligations are applied in deterministic id order). */
  checkpoint: number;
  leaseToken?: string;
  leaseExpiresAt?: string;
  /** Monotonic; every lease claim increments it so a stale worker cannot write. */
  fencingToken: number;
  retryCount: number;
  lastError?: string;
  driftBuckets?: number;
  verifiedAt?: string;
  requestedBy: string;
  approvedBy?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface MigrationObligationRecord {
  migrationId: string;
  ordinal: number;
  obligationId: string;
  obligation: LegacyObligation;
  disposition: ObligationDisposition;
  status: MigrationObligationStatus;
  findings: MigrationFinding[];
  reservationId?: string;
  capacityPoolId?: string;
  date?: string;
  crewId?: string;
  blockId?: string;
  crewMinutes?: number;
  deficitMinutes?: number;
  migratedAt?: string;
  /** Set when an earlier run of the same scope already placed this obligation. */
  adoptedFromMigrationId?: string;
  version: number;
}

/** Legacy rows have no capacity schema; only the fields the fresh-init proof reads. */
export interface LegacyHoldRow {
  holdId?: string;
  vendorId?: string;
  communityId?: string;
  status?: string;
  entityType?: string;
  expiresAt?: string;
}

export interface LegacyReservationRow {
  bookingId?: string;
  vendorId?: string;
  status?: string;
}

/** A clean scope has zero legacy rows; a larger result is reported as truncated rather than paged forever. */
const LEGACY_READ_LIMIT = 5_000;

export class CapacityActivationRepository extends CapacityReservationRepository {
  // ---------------------------------------------------------------------------
  // Activation scopes
  // ---------------------------------------------------------------------------

  scopeItem(scope: CapacityActivationScope): Record<string, unknown> {
    return {
      ...scope,
      PK: CapacityKeys.activationScopePk(scope.scopeId),
      SK: CapacityKeys.activationMetaSk(),
      entityType: CAPACITY_ENTITY.ACTIVATION_SCOPE,
      schemaVersion: CAPACITY_SCHEMA_VERSION,
    };
  }

  scopePutAction(scope: CapacityActivationScope, expectedVersion: number | null): TransactAction {
    return this.conditionalPut(this.scopeItem(scope), expectedVersion);
  }

  historyPutAction(entry: ActivationHistoryEntry): TransactAction {
    return this.conditionalPut(
      {
        ...entry,
        PK: CapacityKeys.activationScopePk(entry.scopeId),
        SK: CapacityKeys.activationHistorySk(entry.sequence),
        entityType: CAPACITY_ENTITY.ACTIVATION_HISTORY,
        schemaVersion: CAPACITY_SCHEMA_VERSION,
      },
      null,
    );
  }

  /** Claims a community for one scope; a community can never belong to two scopes. */
  communityPointerAction(communityId: string, scopeId: string): TransactAction {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          PK: CapacityKeys.activationCommunityPk(communityId),
          SK: CapacityKeys.activationMetaSk(),
          entityType: CAPACITY_ENTITY.ACTIVATION_COMMUNITY,
          communityId,
          scopeId,
        },
        ConditionExpression: 'attribute_not_exists(PK) OR scopeId = :scopeId',
        ExpressionAttributeValues: { ':scopeId': scopeId },
      },
    };
  }

  /** Claims a vendor for one scope, so legacy reservations can find the scope that owns its crews. */
  vendorPointerAction(vendorId: string, scopeId: string): TransactAction {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          PK: CapacityKeys.activationVendorPk(vendorId),
          SK: CapacityKeys.activationMetaSk(),
          entityType: CAPACITY_ENTITY.ACTIVATION_VENDOR,
          vendorId,
          scopeId,
        },
        ConditionExpression: 'attribute_not_exists(PK) OR scopeId = :scopeId',
        ExpressionAttributeValues: { ':scopeId': scopeId },
      },
    };
  }

  /**
   * Pool fence row. Creating it requires that no other scope owns the pool;
   * updates require the same scope, so membership cannot be stolen.
   */
  poolFencePutAction(fence: PoolActivationFence): TransactAction {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          ...fence,
          PK: CapacityKeys.poolPk(fence.capacityPoolId),
          SK: CapacityKeys.poolActivationSk(),
          entityType: CAPACITY_ENTITY.POOL_ACTIVATION,
          schemaVersion: CAPACITY_SCHEMA_VERSION,
        },
        ConditionExpression: 'attribute_not_exists(PK) OR scopeId = :scopeId',
        ExpressionAttributeValues: { ':scopeId': fence.scopeId },
      },
    };
  }

  async getScope(scopeId: string): Promise<CapacityActivationScope | null> {
    return this.getItem<CapacityActivationScope>({ PK: CapacityKeys.activationScopePk(scopeId), SK: CapacityKeys.activationMetaSk() });
  }

  async getScopeIdForCommunity(communityId: string): Promise<string | null> {
    const pointer = await this.getItem<{ scopeId: string }>({
      PK: CapacityKeys.activationCommunityPk(communityId),
      SK: CapacityKeys.activationMetaSk(),
    });
    return pointer?.scopeId ?? null;
  }

  async getScopeIdForVendor(vendorId: string): Promise<string | null> {
    const pointer = await this.getItem<{ scopeId: string }>({
      PK: CapacityKeys.activationVendorPk(vendorId),
      SK: CapacityKeys.activationMetaSk(),
    });
    return pointer?.scopeId ?? null;
  }

  // ---------------------------------------------------------------------------
  // Legacy engine records (read-only; used to prove a fresh-init scope is empty)
  // ---------------------------------------------------------------------------

  /** Slot and community-visit holds still indexed for expiry in one hour bucket (active until swept). */
  async listLegacyHoldsInExpiryBucket(hourBucket: string): Promise<LegacyHoldRow[]> {
    return this.collect<LegacyHoldRow>(
      {
        IndexName: GSI1_INDEX,
        KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
        ExpressionAttributeValues: { ':pk': AvailabilityKeyBuilder.holdExpiryPk(hourBucket), ':prefix': 'HOLD#' },
      },
      LEGACY_READ_LIMIT,
    );
  }

  async listLegacyVisitReservations(vendorId: string): Promise<LegacyReservationRow[]> {
    return this.collect<LegacyReservationRow>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': AvailabilityKeyBuilder.vendorCommunityVisitPk(vendorId), ':prefix': 'CVISIT_RESERVATION#' },
      },
      LEGACY_READ_LIMIT,
    );
  }

  async listLegacyBranchIds(vendorId: string): Promise<string[]> {
    const rows = await this.collect<{ branchId?: string }>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': AvailabilityKeyBuilder.scheduleIndexPk(vendorId), ':prefix': 'BRANCH#' },
      },
      LEGACY_READ_LIMIT,
    );
    return rows.map((row) => row.branchId).filter((branchId): branchId is string => typeof branchId === 'string' && branchId.length > 0);
  }

  async listLegacySlotAllocations(vendorId: string, branchId: string, date: string): Promise<LegacyReservationRow[]> {
    return this.collect<LegacyReservationRow>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': AvailabilityKeyBuilder.dailyPk(vendorId, branchId, date), ':prefix': AvailabilityKeyBuilder.allocationPrefix() },
      },
      LEGACY_READ_LIMIT,
    );
  }

  async listHistory(scopeId: string, limit = 100): Promise<ActivationHistoryEntry[]> {
    const page = await this.page<ActivationHistoryEntry>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': CapacityKeys.activationScopePk(scopeId), ':prefix': CapacityKeys.activationHistoryPrefix() },
        ScanIndexForward: false,
      },
      limit,
    );
    return page.items;
  }

  // ---------------------------------------------------------------------------
  // Migration runs
  // ---------------------------------------------------------------------------

  migrationRunItem(run: MigrationRun): Record<string, unknown> {
    return {
      ...run,
      PK: CapacityKeys.migrationRunPk(run.migrationId),
      SK: CapacityKeys.migrationRunMetaSk(),
      entityType: CAPACITY_ENTITY.MIGRATION_RUN,
      schemaVersion: CAPACITY_SCHEMA_VERSION,
    };
  }

  migrationRunPutAction(run: MigrationRun, expectedVersion: number | null): TransactAction {
    return this.conditionalPut(this.migrationRunItem(run), expectedVersion);
  }

  async getMigrationRun(migrationId: string): Promise<MigrationRun | null> {
    return this.getItem<MigrationRun>({ PK: CapacityKeys.migrationRunPk(migrationId), SK: CapacityKeys.migrationRunMetaSk() });
  }

  obligationItem(record: MigrationObligationRecord): Record<string, unknown> {
    return {
      ...record,
      PK: CapacityKeys.migrationRunPk(record.migrationId),
      SK: CapacityKeys.migrationObligationSk(record.obligationId),
      entityType: CAPACITY_ENTITY.MIGRATION_OBLIGATION,
      schemaVersion: CAPACITY_SCHEMA_VERSION,
    };
  }

  obligationPutAction(record: MigrationObligationRecord, expectedVersion: number | null): TransactAction {
    return this.conditionalPut(this.obligationItem(record), expectedVersion);
  }

  async getObligation(migrationId: string, obligationId: string): Promise<MigrationObligationRecord | null> {
    return this.getItem<MigrationObligationRecord>({
      PK: CapacityKeys.migrationRunPk(migrationId),
      SK: CapacityKeys.migrationObligationSk(obligationId),
    });
  }

  async listObligations(migrationId: string, maxItems = 50_000): Promise<MigrationObligationRecord[]> {
    return this.collect<MigrationObligationRecord>(
      {
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': CapacityKeys.migrationRunPk(migrationId), ':prefix': CapacityKeys.migrationObligationPrefix() },
        ConsistentRead: true,
      },
      maxItems,
    );
  }

  /**
   * Run guard that also advances counters and checkpoint. The lease token and
   * fencing token must still match, so a worker that lost its lease cannot
   * apply another obligation.
   */
  migrationProgressAction(
    run: Pick<MigrationRun, 'migrationId' | 'leaseToken' | 'fencingToken'>,
    progress: { checkpoint: number; migrated: number; crewMinutes: number; deficitMinutes: number },
    now: string,
  ): TransactAction {
    return {
      Update: {
        TableName: this.getTableName(),
        Key: { PK: CapacityKeys.migrationRunPk(run.migrationId), SK: CapacityKeys.migrationRunMetaSk() },
        UpdateExpression:
          'SET checkpoint = :checkpoint, updatedAt = :now, migratedObligations = migratedObligations + :migrated, ' +
          'migratedCrewMinutes = migratedCrewMinutes + :minutes, deficitMinutes = deficitMinutes + :deficit, version = version + :one',
        ConditionExpression: '#status = :migrating AND leaseToken = :lease AND fencingToken = :fence AND leaseExpiresAt > :now',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':checkpoint': progress.checkpoint,
          ':migrated': progress.migrated,
          ':minutes': progress.crewMinutes,
          ':deficit': progress.deficitMinutes,
          ':one': 1,
          ':migrating': MIGRATION_RUN_STATUS.MIGRATING,
          ':lease': run.leaseToken ?? '',
          ':fence': run.fencingToken,
          ':now': now,
        },
      },
    };
  }
}

let defaultRepository: CapacityActivationRepository | undefined;
export function getCapacityActivationRepository(): CapacityActivationRepository {
  defaultRepository ??= new CapacityActivationRepository();
  return defaultRepository;
}
