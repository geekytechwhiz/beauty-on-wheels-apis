import { BaseRepository, ConflictError } from '@api-hub/utils';

import { env } from '../configs/env.config';
import type { CapacityCommitmentDdbItem, CapacityLedgerDdbItem } from '../domain/capacity-commitment';
import { isCoverageApproved } from '../domain/community';
import type { WorkforceCommitment } from '../domain/commitment-supply';
import type { TeamCoverageDdbItem, WorkforceState } from '../domain/team-coverage';
import {
  DEFAULT_WORKFORCE_SETTINGS,
  type StaffWorkSchedule,
  type WorkforceSettings,
} from '../domain/workforce';
import type { CrewDdbItem, StaffDdbItem, VendorCommunityDdbItem, VendorDdbItem } from '../types/repository.types';
import {
  CAPACITY_LEDGER_ENTITY_TYPE,
  WORKFORCE_CHANGE_ENTITY_TYPE,
  WORKFORCE_SETTINGS_ENTITY_TYPE,
  VendorKeyBuilder,
} from '../utils/constants/vendor-key-builder';
import { supplyRecordPuts, type CommitmentSupplyWrite } from './commitment-supply-writes';

/** DynamoDB allows 100 actions per transaction. */
const MAX_TRANSACTION_ACTIONS = 100;

export const WORKFORCE_CHANGE_KIND = {
  SETTINGS: 'settingsChanged',
  TEAM: 'teamChanged',
  STAFF_SCHEDULE: 'staffScheduleChanged',
  COVERAGE_CREATED: 'coverageCreated',
  COVERAGE_CHANGED: 'coverageChanged',
  COVERAGE_SUSPENDED: 'coverageSuspended',
  COVERAGE_RESUMED: 'coverageResumed',
  /** New sales stopped or restored because the vendor or a community approval changed. */
  SALES_STATE_CHANGED: 'salesStateChanged',
  COVERAGE_TERMINATED: 'coverageTerminated',
} as const;
export type WorkforceChangeKind = (typeof WORKFORCE_CHANGE_KIND)[keyof typeof WORKFORCE_CHANGE_KIND];

export interface WorkforceChangeDdbItem {
  PK: string;
  SK: string;
  changeId: string;
  vendorId: string;
  kind: WorkforceChangeKind;
  teamId?: string;
  staffId?: string;
  coverageId?: string;
  /** Changed fields only. */
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reason?: string;
  /** Commitments whose supply was republished in the same transaction. */
  commitmentIds: string[];
  actorId: string;
  correlationId: string;
  at: string;
  entityType: typeof WORKFORCE_CHANGE_ENTITY_TYPE;
}

export interface CommitmentReplan {
  next: WorkforceCommitment;
  expectedVersion: number;
  write: Pick<CommitmentSupplyWrite, 'revision' | 'outbox'>;
}

export interface WorkforceWrite {
  vendorId: string;
  at: string;
  expectedLedgerVersion: number;
  change: WorkforceChangeDdbItem;
  team?: {
    item: CrewDdbItem;
    /** null = create. */
    expectedRevision: number | null;
    /** People joining the team; they must still be active at commit time. */
    joiningStaffIds: string[];
  };
  staff?: { staffId: string; workSchedule: StaffWorkSchedule | null; offeringIds: string[] | null };
  settings?: WorkforceSettings;
  /** expectedVersion null = create. */
  coverage?: { item: TeamCoverageDdbItem; expectedVersion: number | null };
  /** Creating or widening coverage needs the community to be approved at commit time. */
  requireApprovedCommunityId?: string;
  commitments: CommitmentReplan[];
}

export function ledgerPut(tableName: string, input: { vendorId: string; expectedVersion: number; at: string }): Record<string, unknown> {
  const item: CapacityLedgerDdbItem = {
    PK: VendorKeyBuilder.vendorPk(input.vendorId),
    SK: VendorKeyBuilder.capacityLedgerSk(),
    vendorId: input.vendorId,
    version: input.expectedVersion + 1,
    updatedAt: input.at,
    entityType: CAPACITY_LEDGER_ENTITY_TYPE,
  };
  return {
    Put: {
      TableName: tableName,
      Item: item,
      ...(input.expectedVersion === 0
        ? { ConditionExpression: 'attribute_not_exists(PK)' }
        : {
          ConditionExpression: '#version = :expected',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':expected': input.expectedVersion },
        }),
    },
  };
}

/** Insert, or replace the version that was read. */
export function coveragePut(
  tableName: string,
  coverage: { item: TeamCoverageDdbItem; expectedVersion: number | null },
): Record<string, unknown> {
  return {
    Put: {
      TableName: tableName,
      Item: coverage.item,
      ...(coverage.expectedVersion === null
        ? { ConditionExpression: 'attribute_not_exists(PK)' }
        : {
          ConditionExpression: '#version = :expected',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':expected': coverage.expectedVersion },
        }),
    },
  };
}

/**
 * Teams, schedules, coverage and settings of one vendor. The vendor's CAPACITY_LEDGER row is
 * the lock: it is read before everything else and every write replaces it conditionally, in
 * the same transaction, as proposal acceptance does. Two decisions based on the same state
 * can therefore never both commit.
 */
export class WorkforceRepository extends BaseRepository {
  public getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  /** Strongly consistent; the ledger is read first. */
  async loadState(vendorId: string): Promise<WorkforceState> {
    const ledger = await this.get<CapacityLedgerDdbItem>(
      this.getTableName(),
      { PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.capacityLedgerSk() },
      { consistent: true },
    );
    const [settings, teams, staff, coverages, commitments, vendor, communities] = await Promise.all([
      this.getSettings(vendorId),
      this.listChildren<CrewDdbItem>(vendorId, VendorKeyBuilder.crewSkPrefix()),
      this.listChildren<StaffDdbItem>(vendorId, VendorKeyBuilder.staffSkPrefix()),
      this.listCoverages(vendorId),
      this.listChildren<CapacityCommitmentDdbItem>(vendorId, VendorKeyBuilder.capacityCommitmentSkPrefix()),
      this.get<VendorDdbItem>(
        this.getTableName(),
        { PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.vendorSk() },
        { consistent: true },
      ),
      this.listChildren<VendorCommunityDdbItem>(vendorId, VendorKeyBuilder.communitySkPrefix()),
    ]);
    return {
      ledgerVersion: ledger?.version ?? 0,
      settings,
      teams,
      staff: new Map(staff.map((item) => [item.staffId, item])),
      coverages,
      commitments,
      vendorStatus: vendor?.status ?? null,
      approvedCommunityIds: new Set(communities.filter(isCoverageApproved).map((item) => item.communityId)),
    };
  }

  async getSettings(vendorId: string): Promise<WorkforceSettings> {
    const item = await this.get<Partial<WorkforceSettings>>(
      this.getTableName(),
      { PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.workforceSettingsSk() },
      { consistent: true },
    );
    return {
      travelBufferMinutes: item?.travelBufferMinutes ?? DEFAULT_WORKFORCE_SETTINGS.travelBufferMinutes,
      utilizationPercent: item?.utilizationPercent ?? DEFAULT_WORKFORCE_SETTINGS.utilizationPercent,
      maxDailyMinutes: item?.maxDailyMinutes ?? DEFAULT_WORKFORCE_SETTINGS.maxDailyMinutes,
      maxWeeklyMinutes: item?.maxWeeklyMinutes ?? DEFAULT_WORKFORCE_SETTINGS.maxWeeklyMinutes,
    };
  }

  async listCoverages(vendorId: string): Promise<TeamCoverageDdbItem[]> {
    return this.listChildren<TeamCoverageDdbItem>(vendorId, VendorKeyBuilder.teamCoverageSkPrefix());
  }

  async getCoverage(vendorId: string, coverageId: string): Promise<TeamCoverageDdbItem | null> {
    return this.get<TeamCoverageDdbItem>(
      this.getTableName(),
      { PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.teamCoverageSk(coverageId) },
      { consistent: true },
    );
  }

  /** Coverages of every vendor in a community (GSI3, eventually consistent; never used for locking). */
  async listCoveragesByCommunity(input: {
    communityId: string;
    limit?: number;
    lastEvaluatedKey?: Record<string, unknown>;
  }): Promise<{ items: TeamCoverageDdbItem[]; lastEvaluatedKey?: Record<string, unknown> }> {
    return this.queryPage<TeamCoverageDdbItem>({
      TableName: this.getTableName(),
      IndexName: 'GSI3',
      KeyConditionExpression: 'GSI3PK = :pk AND begins_with(GSI3SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.capacityCommitmentGsi3Pk(input.communityId),
        ':sk': VendorKeyBuilder.teamCoverageSkPrefix(),
      },
      Limit: input.limit,
      ExclusiveStartKey: input.lastEvaluatedKey,
    });
  }

  async listChanges(input: {
    vendorId: string;
    limit?: number;
    lastEvaluatedKey?: Record<string, unknown>;
  }): Promise<{ items: WorkforceChangeDdbItem[]; lastEvaluatedKey?: Record<string, unknown> }> {
    return this.queryPage<WorkforceChangeDdbItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.vendorPk(input.vendorId),
        ':sk': VendorKeyBuilder.workforceChangeSkPrefix(),
      },
      ScanIndexForward: false,
      Limit: input.limit,
      ExclusiveStartKey: input.lastEvaluatedKey,
    });
  }

  /**
   * One decision: the changed row, the republished supply of every affected commitment, the
   * audit row and the ledger, all or nothing. Commitments are updated by attribute so sales
   * counters written meanwhile are kept.
   */
  async commit(input: WorkforceWrite): Promise<void> {
    const tableName = this.getTableName();
    const items: Array<Record<string, unknown>> = [
      ledgerPut(tableName, { vendorId: input.vendorId, expectedVersion: input.expectedLedgerVersion, at: input.at }),
      { Put: { TableName: tableName, Item: input.change, ConditionExpression: 'attribute_not_exists(PK)' } },
    ];
    if (input.team) {
      items.push({
        Put: {
          TableName: tableName,
          Item: input.team.item,
          ...(input.team.expectedRevision === null
            ? { ConditionExpression: 'attribute_not_exists(PK)' }
            : {
              ConditionExpression: 'attribute_exists(PK) AND revision = :expected',
              ExpressionAttributeValues: { ':expected': input.team.expectedRevision },
            }),
        },
      });
      for (const staffId of input.team.joiningStaffIds) {
        items.push({
          ConditionCheck: {
            TableName: tableName,
            Key: { PK: VendorKeyBuilder.vendorPk(input.vendorId), SK: VendorKeyBuilder.staffSk(staffId) },
            ConditionExpression: '#status = :active',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':active': 'ACTIVE' },
          },
        });
      }
    }
    if (input.staff) items.push(this.staffScheduleUpdate(input.vendorId, input.staff, input.at));
    if (input.settings) {
      items.push({
        Put: {
          TableName: tableName,
          Item: {
            PK: VendorKeyBuilder.vendorPk(input.vendorId),
            SK: VendorKeyBuilder.workforceSettingsSk(),
            vendorId: input.vendorId,
            ...input.settings,
            updatedAt: input.at,
            entityType: WORKFORCE_SETTINGS_ENTITY_TYPE,
          },
        },
      });
    }
    if (input.coverage) items.push(coveragePut(tableName, input.coverage));
    if (input.requireApprovedCommunityId) {
      items.push({
        ConditionCheck: {
          TableName: tableName,
          Key: { PK: VendorKeyBuilder.vendorPk(input.vendorId), SK: VendorKeyBuilder.communitySk(input.requireApprovedCommunityId) },
          ConditionExpression: 'attribute_exists(PK) AND approvalStatus = :approved',
          ExpressionAttributeValues: { ':approved': 'APPROVED' },
        },
      });
    }
    for (const { next, expectedVersion, write } of input.commitments) {
      items.push(
        {
          Update: {
            TableName: tableName,
            Key: { PK: next.PK, SK: next.SK },
            UpdateExpression:
              'SET commitmentVersion = :next, capacityTerms = :terms, capacitySummary = :summary, #window = :window,'
              + ' salesBlocked = :salesBlocked, salesBlockedByCoverage = :salesBlockedByCoverage, updatedAt = :now',
            ConditionExpression: 'attribute_exists(PK) AND commitmentVersion = :expected AND #status = :status',
            ExpressionAttributeNames: { '#window': 'window', '#status': 'status' },
            ExpressionAttributeValues: {
              ':next': next.commitmentVersion,
              ':expected': expectedVersion,
              ':status': next.status,
              ':terms': next.capacityTerms,
              ':summary': next.capacitySummary,
              ':window': next.window,
              ':salesBlocked': next.salesBlocked === true,
              ':salesBlockedByCoverage': next.salesBlockedByCoverage === true,
              ':now': next.updatedAt,
            },
          },
        },
        ...supplyRecordPuts(tableName, { ...write, crewIds: [] }),
      );
    }
    if (items.length > MAX_TRANSACTION_ACTIONS) {
      throw new ConflictError('This change affects too many commitments to be applied at once', [{
        code: 'WORKFORCE_CHANGE_TOO_LARGE',
        message: `The change updates ${input.commitments.length} commitments; split the coverage over more teams first`,
      }]);
    }
    await this.transactWrite({ TransactItems: items as never });
  }

  private staffScheduleUpdate(
    vendorId: string,
    staff: NonNullable<WorkforceWrite['staff']>,
    at: string,
  ): Record<string, unknown> {
    const set = ['updatedAt = :now'];
    const remove: string[] = [];
    const values: Record<string, unknown> = { ':now': at, ':active': 'ACTIVE' };
    for (const field of ['workSchedule', 'offeringIds'] as const) {
      if (staff[field] === null) {
        remove.push(field);
      } else {
        set.push(`${field} = :${field}`);
        values[`:${field}`] = staff[field];
      }
    }
    return {
      Update: {
        TableName: this.getTableName(),
        Key: { PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.staffSk(staff.staffId) },
        UpdateExpression: `SET ${set.join(', ')}${remove.length > 0 ? ` REMOVE ${remove.join(', ')}` : ''}`,
        ConditionExpression: 'attribute_exists(PK) AND #status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: values,
      },
    };
  }

  private async listChildren<T extends object>(vendorId: string, skPrefix: string): Promise<T[]> {
    return this.queryAll<T>({
      TableName: this.getTableName(),
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: { ':pk': VendorKeyBuilder.vendorPk(vendorId), ':sk': skPrefix },
    });
  }
}

let repository: WorkforceRepository;

export function getWorkforceRepository() {
  if (!repository) {
    repository = new WorkforceRepository();
  }
  return repository;
}
