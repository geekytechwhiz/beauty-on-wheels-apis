import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBRecord } from 'aws-lambda';
import { BaseRepository, ConditionalWriteConflictError } from '@api-hub/utils';

import { env } from '../configs/env.config';
import type { CapacityOutboxDdbItem } from '../domain/capacity-proposal-events';
import { OUTBOX_STATUS } from '../domain/commitment-supply';
import {
  CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE,
  VendorKeyBuilder,
} from '../utils/constants/vendor-key-builder';

const MAX_ERROR_LENGTH = 500;

/** Outbox row from a stream INSERT, or null for any other record. */
export function outboxItemFromStreamRecord(record: DynamoDBRecord): CapacityOutboxDdbItem | null {
  const image = record.dynamodb?.NewImage;
  if (record.eventName !== 'INSERT' || image?.entityType?.S !== CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE) {
    return null;
  }
  return unmarshall(image as Record<string, AttributeValue>) as CapacityOutboxDdbItem;
}

/**
 * Outbox rows for VendorCommitment* and CapacityProposal.* events. Rows are inserted by the commitment
 * and proposal transactions (capacity-proposals / capacity-change-requests repositories); this
 * repository only reads pending rows and records publish outcomes.
 */
export class CapacityCommitmentOutboxRepository extends BaseRepository {
  public getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  async getOutbox(key: { PK: string; SK: string }): Promise<CapacityOutboxDdbItem | null> {
    return this.get<CapacityOutboxDdbItem>(this.getTableName(), key, { consistent: true });
  }

  /**
   * Pending rows created before `createdBefore`, oldest first. Sparse GSI1: published
   * rows drop their GSI1 keys, so this partition only ever holds the backlog.
   */
  async listPending(input: { createdBefore: string; limit: number }): Promise<CapacityOutboxDdbItem[]> {
    const page = await this.queryPage<CapacityOutboxDdbItem>({
      TableName: this.getTableName(),
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK < :before',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.capacityEventPendingGsi1Pk(),
        ':before': input.createdBefore,
      },
      Limit: input.limit,
      ScanIndexForward: true,
    });
    return page.items;
  }

  /** Idempotent: a row already published by another worker is left as is. */
  async markPublished(item: Pick<CapacityOutboxDdbItem, 'PK' | 'SK' | 'eventId'>, at: string): Promise<void> {
    try {
      await this.update({
        TableName: this.getTableName(),
        Key: { PK: item.PK, SK: item.SK },
        UpdateExpression: 'SET #status = :published, publishedAt = :at ADD publishAttempts :one REMOVE GSI1PK, GSI1SK, lastError',
        ConditionExpression: 'eventId = :eventId AND #status = :pending',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':published': OUTBOX_STATUS.PUBLISHED,
          ':pending': OUTBOX_STATUS.PENDING,
          ':eventId': item.eventId,
          ':at': at,
          ':one': 1,
        },
      });
    } catch (err) {
      if (!isConditionalFailure(err)) throw err;
    }
  }

  async recordFailure(item: Pick<CapacityOutboxDdbItem, 'PK' | 'SK' | 'eventId'>, error: string): Promise<void> {
    try {
      await this.update({
        TableName: this.getTableName(),
        Key: { PK: item.PK, SK: item.SK },
        UpdateExpression: 'SET lastError = :error ADD publishAttempts :one',
        ConditionExpression: 'eventId = :eventId AND #status = :pending',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':error': error.slice(0, MAX_ERROR_LENGTH),
          ':pending': OUTBOX_STATUS.PENDING,
          ':eventId': item.eventId,
          ':one': 1,
        },
      });
    } catch (err) {
      if (!isConditionalFailure(err)) throw err;
    }
  }
}

function isConditionalFailure(err: unknown): boolean {
  return err instanceof ConditionalWriteConflictError
    || (err as { name?: string } | null)?.name === 'ConditionalCheckFailedException';
}

let repository: CapacityCommitmentOutboxRepository;

export function getCapacityCommitmentOutboxRepository() {
  if (!repository) {
    repository = new CapacityCommitmentOutboxRepository();
  }
  return repository;
}
