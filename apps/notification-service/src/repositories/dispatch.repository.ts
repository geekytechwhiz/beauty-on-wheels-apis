import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import {
  DELIVERY_RETENTION_DAYS,
  DELIVERY_STATUS,
  DUE_SHARD_COUNT,
  ENTITY_TYPE,
  OUTBOX_STATUS,
  type DeliveryStatus,
} from '../domain/constants';
import { NotificationKeys, shardOf } from '../domain/keys';
import type { DeliveryRecord, InstallationRecord, OutboxRecord } from '../types/records';
import { addDays, epochSeconds, isContention } from './contention';

const LEASE_MS = 2 * 60 * 1000;

export const CLAIM_STATE = {
  CLAIMED: 'claimed',
  /** Another worker holds a live lease and may still need a retry. */
  IN_FLIGHT: 'inFlight',
  DONE: 'done',
} as const;

export type DeliveryClaim =
  | { state: typeof CLAIM_STATE.CLAIMED; record: DeliveryRecord }
  | { state: typeof CLAIM_STATE.IN_FLIGHT | typeof CLAIM_STATE.DONE };

/** Sorts after every id that shares the same due time. */
const AFTER_ANY_ID = '#\uffff';

/** Push work for a notification: when it is due, and what happened on each device. */
export class DispatchRepository extends BaseRepository {
  async getOutbox(notificationId: string): Promise<OutboxRecord | null> {
    return this.get<OutboxRecord>(env.TABLE_NAME, this.outboxKey(notificationId), { consistent: true });
  }

  async dueOutbox(shard: number, now: string, limit: number): Promise<OutboxRecord[]> {
    return this.due<OutboxRecord>(NotificationKeys.outboxDuePk(shard), now, limit);
  }

  /** False when it was already queued, which is harmless: delivery is idempotent per device. */
  async markQueued(notificationId: string, now: string): Promise<boolean> {
    return this.updateIf({
      Key: this.outboxKey(notificationId),
      UpdateExpression: 'SET #status = :queued, updatedAt = :now REMOVE GSI1PK, GSI1SK',
      ConditionExpression: '#status = :pending',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':queued': OUTBOX_STATUS.QUEUED, ':pending': OUTBOX_STATUS.PENDING, ':now': now },
    });
  }

  /** Puts the push back on the due index, for example until quiet hours end. */
  async reschedule(notificationId: string, dueAt: string, now: string): Promise<boolean> {
    return this.updateIf({
      Key: this.outboxKey(notificationId),
      UpdateExpression: 'SET #status = :pending, dueAt = :dueAt, updatedAt = :now, GSI1PK = :pk, GSI1SK = :sk',
      ConditionExpression: '#status <> :completed AND attribute_exists(PK)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':pending': OUTBOX_STATUS.PENDING,
        ':completed': OUTBOX_STATUS.COMPLETED,
        ':dueAt': dueAt,
        ':now': now,
        ':pk': NotificationKeys.outboxDuePk(shardOf(notificationId, DUE_SHARD_COUNT)),
        ':sk': NotificationKeys.dueSk(dueAt, notificationId),
      },
    });
  }

  async complete(notificationId: string, outcome: NonNullable<OutboxRecord['outcome']>, now: string): Promise<boolean> {
    return this.updateIf({
      Key: this.outboxKey(notificationId),
      UpdateExpression: 'SET #status = :completed, outcome = :outcome, updatedAt = :now REMOVE GSI1PK, GSI1SK',
      ConditionExpression: '#status <> :completed AND attribute_exists(PK)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':completed': OUTBOX_STATUS.COMPLETED, ':outcome': outcome, ':now': now },
    });
  }

  /**
   * Takes the right to send to one device. A lapsed lease means a worker stopped between sending and recording: the push may
   * have gone out, so it becomes `ambiguous` and is not sent again.
   */
  async claimDelivery(
    notificationId: string,
    installation: InstallationRecord,
    now: string,
  ): Promise<DeliveryClaim> {
    const key = {
      PK: NotificationKeys.notificationPk(notificationId),
      SK: NotificationKeys.deliverySk(installation.installationId, installation.tokenGeneration),
    };
    const existing = await this.get<DeliveryRecord>(env.TABLE_NAME, key, { consistent: true });
    const leaseUntil = new Date(Date.parse(now) + LEASE_MS).toISOString();

    if (!existing) {
      const record: DeliveryRecord = {
        ...key,
        entityType: ENTITY_TYPE.DELIVERY,
        notificationId,
        installationId: installation.installationId,
        appId: installation.appId,
        tokenGeneration: installation.tokenGeneration,
        status: DELIVERY_STATUS.SENDING,
        attemptCount: 1,
        leaseUntil,
        createdAt: now,
        updatedAt: now,
        ttl: epochSeconds(addDays(now, DELIVERY_RETENTION_DAYS)),
      };
      try {
        await this.put(env.TABLE_NAME, record, 'attribute_not_exists(PK)');
        return { state: CLAIM_STATE.CLAIMED, record };
      } catch (error) {
        if (isContention(error)) return { state: CLAIM_STATE.IN_FLIGHT };
        throw error;
      }
    }

    if (existing.status === DELIVERY_STATUS.SENDING) {
      if ((existing.leaseUntil ?? '') > now) return { state: CLAIM_STATE.IN_FLIGHT };
      await this.finishDelivery(existing, DELIVERY_STATUS.AMBIGUOUS, now, { errorCode: 'leaseExpired' });
      return { state: CLAIM_STATE.DONE };
    }
    if (existing.status !== DELIVERY_STATUS.PENDING) return { state: CLAIM_STATE.DONE };

    const claimed = await this.updateIf({
      Key: key,
      UpdateExpression: 'SET #status = :sending, attemptCount = :next, leaseUntil = :lease, updatedAt = :now',
      ConditionExpression: '#status = :pending AND attemptCount = :current',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':sending': DELIVERY_STATUS.SENDING,
        ':pending': DELIVERY_STATUS.PENDING,
        ':current': existing.attemptCount,
        ':next': existing.attemptCount + 1,
        ':lease': leaseUntil,
        ':now': now,
      },
    });
    if (!claimed) return { state: CLAIM_STATE.IN_FLIGHT };
    return {
      state: CLAIM_STATE.CLAIMED,
      record: { ...existing, status: DELIVERY_STATUS.SENDING, attemptCount: existing.attemptCount + 1, leaseUntil },
    };
  }

  /** The provider accepted the push. Indexes the ticket so its receipt is fetched later. */
  async acceptDelivery(record: DeliveryRecord, ticketId: string, receiptDueAt: string, now: string): Promise<boolean> {
    const id = `${record.notificationId}:${record.installationId}`;
    return this.updateIf({
      Key: { PK: record.PK, SK: record.SK },
      UpdateExpression:
        'SET #status = :accepted, ticketId = :ticketId, acceptedAt = :now, updatedAt = :now, GSI1PK = :pk, GSI1SK = :sk REMOVE leaseUntil, errorCode',
      ConditionExpression: '#status = :sending AND attemptCount = :attempt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':accepted': DELIVERY_STATUS.PROVIDER_ACCEPTED,
        ':sending': DELIVERY_STATUS.SENDING,
        ':attempt': record.attemptCount,
        ':ticketId': ticketId,
        ':now': now,
        ':pk': NotificationKeys.receiptDuePk(shardOf(id, DUE_SHARD_COUNT)),
        ':sk': NotificationKeys.dueSk(receiptDueAt, id),
      },
    });
  }

  /** Moves a delivery on from the state the caller last saw, and off the receipt index. */
  async finishDelivery(
    record: DeliveryRecord,
    status: DeliveryStatus,
    now: string,
    detail: { errorCode?: string } = {},
  ): Promise<boolean> {
    return this.updateIf({
      Key: { PK: record.PK, SK: record.SK },
      UpdateExpression: `SET #status = :status, updatedAt = :now${
        detail.errorCode ? ', errorCode = :errorCode' : ''
      } REMOVE leaseUntil, GSI1PK, GSI1SK`,
      ConditionExpression: '#status = :seen AND attemptCount = :attempt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':status': status,
        ':seen': record.status,
        ':attempt': record.attemptCount,
        ':now': now,
        ...(detail.errorCode ? { ':errorCode': detail.errorCode } : {}),
      },
    });
  }

  async dueReceipts(shard: number, now: string, limit: number): Promise<DeliveryRecord[]> {
    return this.due<DeliveryRecord>(NotificationKeys.receiptDuePk(shard), now, limit);
  }

  async deferReceipt(record: DeliveryRecord, dueAt: string, now: string): Promise<boolean> {
    return this.updateIf({
      Key: { PK: record.PK, SK: record.SK },
      UpdateExpression: 'SET GSI1SK = :sk, updatedAt = :now',
      ConditionExpression: '#status = :accepted AND attribute_exists(GSI1PK)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':accepted': DELIVERY_STATUS.PROVIDER_ACCEPTED,
        ':sk': NotificationKeys.dueSk(dueAt, `${record.notificationId}:${record.installationId}`),
        ':now': now,
      },
    });
  }

  /** Oldest first with no lower bound, so work missed while the tick was down is still found. */
  private async due<T>(pk: string, now: string, limit: number): Promise<T[]> {
    return this.query<T>({
      TableName: env.TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK <= :to',
      ExpressionAttributeValues: { ':pk': pk, ':to': `${now}${AFTER_ANY_ID}` },
      Limit: limit,
    });
  }

  private async updateIf(params: Omit<Parameters<BaseRepository['update']>[0], 'TableName'>): Promise<boolean> {
    try {
      await this.update({ TableName: env.TABLE_NAME, ...params });
      return true;
    } catch (error) {
      if (isContention(error)) return false;
      throw error;
    }
  }

  private outboxKey(notificationId: string) {
    return { PK: NotificationKeys.notificationPk(notificationId), SK: NotificationKeys.outboxSk };
  }
}

let repository: DispatchRepository | undefined;

export function getDispatchRepository(): DispatchRepository {
  repository ??= new DispatchRepository();
  return repository;
}
