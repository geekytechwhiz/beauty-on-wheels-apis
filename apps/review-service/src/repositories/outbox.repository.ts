import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBRecord } from 'aws-lambda';

import { ENTITY } from '../domain/constants';
import { OUTBOX_SHARDS, gsi2, keys } from '../domain/keys';
import type { OutboxRecord } from '../events/outbox-events';
import { TableRepository, toRecord, ttlAfter } from './table.repository';

const KEEP_PUBLISHED_DAYS = 30;

export function outboxFromStream(record: DynamoDBRecord): OutboxRecord | undefined {
  if (record.eventName !== 'INSERT' || !record.dynamodb?.NewImage) return undefined;
  const image = unmarshall(record.dynamodb.NewImage as Parameters<typeof unmarshall>[0]);
  return image.entityType === ENTITY.OUTBOX ? toRecord<OutboxRecord>(image) : undefined;
}

export class OutboxRepository extends TableRepository {
  /** Undefined once the event was published. */
  async getPending(eventId: string): Promise<OutboxRecord | undefined> {
    const record = await this.read<OutboxRecord & { publishedAt?: string }>(keys.outbox(eventId));
    return record && !record.publishedAt ? record : undefined;
  }

  async markPublished(eventId: string, now: Date): Promise<void> {
    await this.update({
      TableName: this.table,
      Key: keys.outbox(eventId),
      UpdateExpression: 'SET publishedAt = :now, #ttl = :ttl REMOVE GSI2PK, GSI2SK',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':now': now.toISOString(), ':ttl': ttlAfter(now, KEEP_PUBLISHED_DAYS) },
    });
  }

  /** Oldest first within each shard. */
  async listPending(input: { createdBefore: string; limitPerShard: number }): Promise<string[]> {
    const shards = await Promise.all(
      Array.from({ length: OUTBOX_SHARDS }, (_, shard) =>
        this.query<{ GSI2SK: string }>({
          TableName: this.table,
          IndexName: 'GSI2',
          KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK < :before',
          ExpressionAttributeValues: { ':pk': gsi2.pendingOutbox(shard), ':before': input.createdBefore },
          Limit: input.limitPerShard,
        }),
      ),
    );
    // The index holds keys only; its sort key is `createdAt#eventId`.
    return shards.flat().map((row) => row.GSI2SK.split('#')[1]);
  }
}
