import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { DELIVERY_RETENTION_DAYS, DUE_SHARD_COUNT, ENTITY_TYPE, OUTBOX_STATUS } from '../domain/constants';
import { NotificationKeys, sha256, shardOf } from '../domain/keys';
import type { IntentRecord, ScheduleRunRecord } from '../types/records';
import { addDays, epochSeconds, isContention } from './contention';

const RUN_LEASE_MS = 6 * 60 * 1000;
/** Sorts after every id that shares the same due time. */
const AFTER_ANY_ID = '#\uffff';

export interface SaveIntentInput {
  /** The same key is planned once. */
  key: string;
  ruleCode: string;
  payload: unknown;
  dueAt: string;
  expiresAt: string;
  correlationId?: string;
  now: string;
}

/** Work the clock starts: single notifications planned for later, and one run per daily rule and date. */
export class ScheduleRepository extends BaseRepository {
  async saveIntent(input: SaveIntentInput): Promise<boolean> {
    const intentId = sha256(input.key);
    const record: IntentRecord = {
      PK: NotificationKeys.intentPk(input.key),
      SK: NotificationKeys.metaSk,
      entityType: ENTITY_TYPE.INTENT,
      intentId,
      ruleCode: input.ruleCode,
      payload: input.payload,
      status: OUTBOX_STATUS.PENDING,
      dueAt: input.dueAt,
      expiresAt: input.expiresAt,
      correlationId: input.correlationId,
      createdAt: input.now,
      updatedAt: input.now,
      GSI1PK: NotificationKeys.intentDuePk(shardOf(intentId, DUE_SHARD_COUNT)),
      GSI1SK: NotificationKeys.dueSk(input.dueAt, intentId),
      ttl: epochSeconds(addDays(input.expiresAt, DELIVERY_RETENTION_DAYS)),
    };
    return this.ifUncontended(() => this.put(env.TABLE_NAME, record, 'attribute_not_exists(PK)'));
  }

  async dueIntents(shard: number, now: string, limit: number): Promise<IntentRecord[]> {
    return this.query<IntentRecord>({
      TableName: env.TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK <= :to',
      ExpressionAttributeValues: { ':pk': NotificationKeys.intentDuePk(shard), ':to': `${now}${AFTER_ANY_ID}` },
      Limit: limit,
    });
  }

  async completeIntent(intent: IntentRecord, outcome: string, now: string): Promise<boolean> {
    return this.ifUncontended(() =>
      this.update({
        TableName: env.TABLE_NAME,
        Key: { PK: intent.PK, SK: intent.SK },
        UpdateExpression: 'SET #status = :completed, outcome = :outcome, updatedAt = :now REMOVE GSI1PK, GSI1SK',
        ConditionExpression: '#status = :pending',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':completed': OUTBOX_STATUS.COMPLETED, ':pending': OUTBOX_STATUS.PENDING, ':outcome': outcome, ':now': now,
        },
      }),
    );
  }

  /**
   * Takes the run of one rule on one date. Null when it is finished or another worker has it.
   * A lapsed lease is taken over; the notifications already written are not repeated.
   */
  async claimRun(ruleCode: string, date: string, now: string): Promise<ScheduleRunRecord | null> {
    const key = { PK: NotificationKeys.scheduleRunPk(ruleCode, date), SK: NotificationKeys.metaSk };
    const current = await this.get<ScheduleRunRecord>(env.TABLE_NAME, key, { consistent: true });
    if (current && (current.status === 'completed' || (current.leaseUntil ?? '') > now)) return null;
    const next: ScheduleRunRecord = {
      ...key,
      entityType: ENTITY_TYPE.SCHEDULE_RUN,
      ruleCode,
      date,
      status: 'running',
      attemptCount: (current?.attemptCount ?? 0) + 1,
      leaseUntil: new Date(Date.parse(now) + RUN_LEASE_MS).toISOString(),
      startedAt: current?.startedAt ?? now,
      ttl: epochSeconds(addDays(now, DELIVERY_RETENTION_DAYS)),
    };
    const claimed = await this.ifUncontended(async () => {
      if (!current) return this.put(env.TABLE_NAME, next, 'attribute_not_exists(PK)');
      return this.update({
        TableName: env.TABLE_NAME,
        Key: key,
        UpdateExpression: 'SET attemptCount = :next, leaseUntil = :lease',
        ConditionExpression: '#status = :running AND attemptCount = :seen',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':next': next.attemptCount, ':lease': next.leaseUntil, ':running': 'running', ':seen': current.attemptCount,
        },
      });
    });
    return claimed ? next : null;
  }

  async completeRun(run: ScheduleRunRecord, created: number, now: string): Promise<boolean> {
    return this.releaseRun(run, 'SET #status = :completed, completedAt = :now, created = :created REMOVE leaseUntil', {
      ':completed': 'completed', ':now': now, ':created': created,
    });
  }

  /** Lets the next tick try again without waiting for the lease. */
  async abandonRun(run: ScheduleRunRecord): Promise<boolean> {
    return this.releaseRun(run, 'REMOVE leaseUntil', {});
  }

  private async releaseRun(run: ScheduleRunRecord, expression: string, values: Record<string, unknown>): Promise<boolean> {
    return this.ifUncontended(() =>
      this.update({
        TableName: env.TABLE_NAME,
        Key: { PK: run.PK, SK: run.SK },
        UpdateExpression: expression,
        ConditionExpression: '#status = :running AND attemptCount = :attempt',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':running': 'running', ':attempt': run.attemptCount, ...values },
      }),
    );
  }

  private async ifUncontended(write: () => Promise<unknown>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (error) {
      if (isContention(error)) return false;
      throw error;
    }
  }
}

let repository: ScheduleRepository | undefined;

export function getScheduleRepository(): ScheduleRepository {
  repository ??= new ScheduleRepository();
  return repository;
}
