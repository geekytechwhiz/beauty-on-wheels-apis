import { BaseRepository, ConditionalWriteConflictError } from '@api-hub/utils';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';

import { env } from '../configs/env.config';
import { dueShard } from '../domain/visit-generation';
import type { CustomerPlanRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import type { CustomerPlanChangeOutboxRecord } from '../types/plan-checkout.types';
import type {
  PlanExceptionKind,
  PlanExceptionRecord,
  PlanExceptionStatus,
  PlanScheduleRecord,
  PlanScheduleRevisionRecord,
} from '../types/plan-schedule.types';
import {
  buildInitializedAssignmentHistory,
  toAssignmentHistoryItem,
  toPlanItemForCheckout,
  toVisitItemForCheckout,
} from './customer-plans.repository';

export type ScheduleTransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const SCHEDULE_SK = 'SCHEDULE#CURRENT';
const OUTBOX_CLEANUP_SECONDS = 30 * 24 * 60 * 60;

/**
 * Recurring schedule, generation cursor and operational exceptions of V2 plans (same booking table).
 *
 *   schedule    PK CUSTOMER_PLAN#{planId}  SK SCHEDULE#CURRENT
 *               GSI2 VISIT_GENERATION_DUE#{shard} / {nextGenerationAt}#{planId}   sparse, live schedules only
 *   revision    PK CUSTOMER_PLAN#{planId}  SK SCHEDULE_REV#{version:04d}          immutable
 *   exception   PK CUSTOMER_PLAN#{planId}  SK OPS_EXCEPTION#{kind}
 *               GSI2 OPS_EXCEPTION#{status} / {openedAt}#{planId}#{kind}
 *               GSI1 VENDOR#{vendorId} / PLAN_EXCEPTION#{openedAt}#{planId}#{kind}   open only
 *   outbox      PK CUSTOMER_PLAN#{planId}  SK OUTBOX#{change}#{version}
 *
 * One worker at a time writes visits of a plan: it holds the schedule's lease, and every one of its
 * writes checks that lease. Whoever changes the plan removes the lease in the same transaction, so a
 * worker that read the plan before the change can no longer write anything.
 */
export class PlanScheduleRepository extends BaseRepository {
  constructor(private readonly shards: () => number) {
    super();
  }

  getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  // --- Schedule --------------------------------------------------------------

  async getSchedule(planId: string): Promise<PlanScheduleRecord | null> {
    const item = await this.get<PlanScheduleRecord & Record<string, unknown>>(this.getTableName(), scheduleKey(planId), { consistent: true });
    return item ? withoutKeys<PlanScheduleRecord>(item) : null;
  }

  async listRevisions(planId: string): Promise<PlanScheduleRevisionRecord[]> {
    const items = await this.queryAll<PlanScheduleRevisionRecord & Record<string, unknown>>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': `CUSTOMER_PLAN#${planId}`, ':prefix': 'SCHEDULE_REV#' },
    });
    return items.map((item) => withoutKeys<PlanScheduleRevisionRecord>(item));
  }

  schedulePut(record: PlanScheduleRecord, guard: { absent: true } | { leaseToken: string } | { version: number }): ScheduleTransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          ...record,
          ...scheduleKey(record.planId),
          entityType: 'PlanSchedule',
          ...(record.nextGenerationAt ? this.dueIndex(record.planId, record.nextGenerationAt) : {}),
        },
        ...('absent' in guard
          ? { ConditionExpression: 'attribute_not_exists(PK)' }
          : 'leaseToken' in guard
            ? { ConditionExpression: 'leaseToken = :guard', ExpressionAttributeValues: { ':guard': guard.leaseToken } }
            : {
                ConditionExpression: '#version = :guard',
                ExpressionAttributeNames: { '#version': 'version' },
                ExpressionAttributeValues: { ':guard': guard.version },
              }),
      },
    };
  }

  revisionPut(record: PlanScheduleRevisionRecord): ScheduleTransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          ...record,
          PK: `CUSTOMER_PLAN#${record.planId}`,
          SK: `SCHEDULE_REV#${String(record.version).padStart(4, '0')}`,
          entityType: 'PlanScheduleRevision',
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    };
  }

  /** Part of every plan change: stops the current worker and asks for a fresh run now. */
  fence(planId: string, nowIso: string): ScheduleTransactItem {
    const index = this.dueIndex(planId, nowIso);
    return {
      Update: {
        TableName: this.getTableName(),
        Key: scheduleKey(planId),
        UpdateExpression: 'SET nextGenerationAt = :now, GSI2PK = :pk, GSI2SK = :sk, updatedAt = :now REMOVE leaseToken, leaseExpiresAt',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeValues: { ':now': nowIso, ':pk': index.GSI2PK, ':sk': index.GSI2SK },
      },
    };
  }

  /** Null when another live worker has the plan. The holder may call it again to read fresh state. */
  async acquire(planId: string, token: string, nowIso: string, leaseExpiresAt: string): Promise<PlanScheduleRecord | null> {
    try {
      await this.transactWrite({
        TransactItems: [{
          Update: {
            TableName: this.getTableName(),
            Key: scheduleKey(planId),
            UpdateExpression: 'SET leaseToken = :token, leaseExpiresAt = :until',
            ConditionExpression: 'attribute_exists(PK) AND (attribute_not_exists(leaseToken) OR leaseToken = :token OR leaseExpiresAt <= :now)',
            ExpressionAttributeValues: { ':token': token, ':until': leaseExpiresAt, ':now': nowIso },
          },
        }],
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return null;
      throw error;
    }
    const schedule = await this.getSchedule(planId);
    return schedule?.leaseToken === token ? schedule : null;
  }

  /** Writes visits only while the lease is still held. New rows are absent-only, changed rows version-checked. */
  async applyVisits(input: {
    planId: string;
    leaseToken: string;
    create?: PackageVisitRecord[];
    update?: Array<{ next: PackageVisitRecord; expectedVersion: number }>;
  }): Promise<void> {
    await this.transactWrite({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: this.getTableName(),
            Key: scheduleKey(input.planId),
            ConditionExpression: 'leaseToken = :token',
            ExpressionAttributeValues: { ':token': input.leaseToken },
          },
        },
        ...(input.create ?? []).flatMap((visit): ScheduleTransactItem[] => [
          { Put: { TableName: this.getTableName(), Item: toVisitItemForCheckout(visit), ConditionExpression: 'attribute_not_exists(PK)' } },
          {
            Put: {
              TableName: this.getTableName(),
              Item: toAssignmentHistoryItem(buildInitializedAssignmentHistory(visit)),
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
        ]),
        ...(input.update ?? []).map(({ next, expectedVersion }): ScheduleTransactItem => ({
          Put: {
            TableName: this.getTableName(),
            Item: toVisitItemForCheckout(next),
            ConditionExpression: 'version = :expected',
            ExpressionAttributeValues: { ':expected': expectedVersion },
          },
        })),
      ],
    });
  }

  planPut(next: CustomerPlanRecord, expectedVersion: number): ScheduleTransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: toPlanItemForCheckout(next),
        ConditionExpression: 'version = :expected',
        ExpressionAttributeValues: { ':expected': expectedVersion },
      },
    };
  }

  outboxPut(record: CustomerPlanChangeOutboxRecord, nowIso: string): ScheduleTransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          ...record,
          PK: `CUSTOMER_PLAN#${record.payload.planId}`,
          SK: `OUTBOX#${record.change}#${record.payload.aggregateVersion}`,
          createdAt: nowIso,
          expiresAt: Math.floor(Date.parse(nowIso) / 1000) + OUTBOX_CLEANUP_SECONDS,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    };
  }

  async commit(items: ScheduleTransactItem[]): Promise<void> {
    await this.transactWrite({ TransactItems: items });
  }

  // --- Due work --------------------------------------------------------------

  async listDue(shard: number, nowIso: string, limit: number): Promise<Array<{ planId: string; nextGenerationAt: string }>> {
    const page = await this.queryPage<{ planId: string; nextGenerationAt: string }>({
      TableName: this.getTableName(),
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK <= :upTo',
      ExpressionAttributeValues: { ':pk': `VISIT_GENERATION_DUE#${shard}`, ':upTo': `${nowIso}#\uffff` },
      ScanIndexForward: true,
      Limit: limit,
    });
    return page.items.map(({ planId, nextGenerationAt }) => ({ planId, nextGenerationAt }));
  }

  /**
   * Hands a due plan to one dispatcher and hides it until `until`. A message that is lost
   * therefore costs that delay and nothing else. False when someone else was first.
   */
  async claimDue(due: { planId: string; nextGenerationAt: string }, until: string): Promise<boolean> {
    try {
      await this.transactWrite({
        TransactItems: [{
          Update: {
            TableName: this.getTableName(),
            Key: scheduleKey(due.planId),
            UpdateExpression: 'SET nextGenerationAt = :until, GSI2SK = :sk',
            ConditionExpression: 'nextGenerationAt = :seen',
            ExpressionAttributeValues: { ':until': until, ':sk': this.dueIndex(due.planId, until).GSI2SK, ':seen': due.nextGenerationAt },
          },
        }],
      });
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  private dueIndex(planId: string, at: string) {
    return { GSI2PK: `VISIT_GENERATION_DUE#${dueShard(planId, this.shards())}`, GSI2SK: `${at}#${planId}` };
  }

  // --- Exceptions -------------------------------------------------------------

  async getException(planId: string, kind: PlanExceptionKind): Promise<PlanExceptionRecord | null> {
    const item = await this.get<PlanExceptionRecord & Record<string, unknown>>(
      this.getTableName(),
      { PK: `CUSTOMER_PLAN#${planId}`, SK: `OPS_EXCEPTION#${kind}` },
      { consistent: true },
    );
    return item ? withoutKeys<PlanExceptionRecord>(item) : null;
  }

  /** One row per plan and kind, so an exception that keeps happening never floods the list. */
  async saveException(record: PlanExceptionRecord): Promise<void> {
    const suffix = `${record.openedAt}#${record.planId}#${record.kind}`;
    await this.put(this.getTableName(), {
      ...record,
      PK: `CUSTOMER_PLAN#${record.planId}`,
      SK: `OPS_EXCEPTION#${record.kind}`,
      entityType: 'PlanException',
      GSI2PK: `OPS_EXCEPTION#${record.status}`,
      GSI2SK: suffix,
      ...(record.status === 'open' ? { GSI1PK: `VENDOR#${record.vendorId}`, GSI1SK: `PLAN_EXCEPTION#${suffix}` } : {}),
    });
  }

  async listExceptions(input: { status: PlanExceptionStatus; limit: number; startKey?: Record<string, unknown> }) {
    return this.exceptionPage({
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': `OPS_EXCEPTION#${input.status}` },
      Limit: input.limit,
      ...(input.startKey ? { ExclusiveStartKey: input.startKey } : {}),
    });
  }

  async listVendorExceptions(vendorId: string, limit: number) {
    return this.exceptionPage({
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
      ExpressionAttributeValues: { ':pk': `VENDOR#${vendorId}`, ':prefix': 'PLAN_EXCEPTION#' },
      Limit: limit,
    });
  }

  private async exceptionPage(query: {
    IndexName: string;
    KeyConditionExpression: string;
    ExpressionAttributeValues: Record<string, unknown>;
    Limit: number;
    ExclusiveStartKey?: Record<string, unknown>;
  }): Promise<{ items: PlanExceptionRecord[]; lastEvaluatedKey?: Record<string, unknown> }> {
    const page = await this.queryPage<PlanExceptionRecord & Record<string, unknown>>({
      TableName: this.getTableName(),
      ScanIndexForward: true,
      ...query,
    });
    return {
      items: page.items.map((item) => withoutKeys<PlanExceptionRecord>(item)),
      ...(page.lastEvaluatedKey ? { lastEvaluatedKey: page.lastEvaluatedKey } : {}),
    };
  }
}

function scheduleKey(planId: string) {
  return { PK: `CUSTOMER_PLAN#${planId}`, SK: SCHEDULE_SK };
}

function withoutKeys<T>(item: Record<string, unknown>): T {
  const { PK: _pk, SK: _sk, GSI1PK: _a, GSI1SK: _b, GSI2PK: _c, GSI2SK: _d, entityType: _e, ...record } = item;
  return record as T;
}

let repository: PlanScheduleRepository | undefined;

export function getPlanScheduleRepository(shards: () => number): PlanScheduleRepository {
  repository ??= new PlanScheduleRepository(shards);
  return repository;
}
