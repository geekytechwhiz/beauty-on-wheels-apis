import { randomUUID } from 'crypto';

import { BaseRepository, sha256Hex } from '@api-hub/utils';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';

import { env } from '../configs/env.config';
import { ENTITY } from '../domain/constants';
import { REVIEW_ERROR, ReviewError } from '../domain/errors';
import { OUTBOX_SHARDS, gsi2, keys } from '../domain/keys';
import type { OutboxEvent } from '../events/outbox-events';
import { isContention, withOptimisticRetry } from './contention';

export type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
export type Key = { PK: string; SK: string };

const IDEMPOTENCY_DAYS = 30;
const INDEX_ATTRIBUTES = ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK', 'entityType', 'ttl'];

export interface IdempotentCommand {
  hash: string;
  requestHash: string;
}

/** The key is scoped to the caller and the operation, so callers can never see each other's results. */
export function idempotentCommand(principalId: string, operation: string, key: string, request: unknown): IdempotentCommand {
  return {
    hash: sha256Hex(JSON.stringify([principalId, operation, key])),
    requestHash: sha256Hex(JSON.stringify(request)),
  };
}

export function ttlAfter(now: Date, days: number): number {
  return Math.floor(now.getTime() / 1000) + days * 24 * 60 * 60;
}

/** Removes storage attributes, so keys never leave the repository. */
export function toRecord<T>(item: object): T {
  return Object.fromEntries(Object.entries(item).filter(([name]) => !INDEX_ATTRIBUTES.includes(name))) as T;
}

export class TableRepository extends BaseRepository {
  protected get table(): string {
    return env.TABLE_NAME;
  }

  /** Always strongly consistent: every decision here is made on current data. */
  protected async read<T>(key: Key): Promise<T | null> {
    const item = await this.get<object>(this.table, key, { consistent: true });
    return item ? toRecord<T>(item) : null;
  }

  async commit(items: TransactItem[]): Promise<void> {
    await this.transactWrite({ TransactItems: items });
  }

  putNew(key: Key, entityType: string, record: object): TransactItem {
    return {
      Put: {
        TableName: this.table,
        Item: withoutUndefined({ ...record, ...key, entityType }),
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    };
  }

  /** Replaces a record only while these fields still have the values the decision was based on. */
  putIfUnchanged(key: Key, entityType: string, record: object, expected: Record<string, unknown>): TransactItem {
    const fields = Object.keys(expected);
    return {
      Put: {
        TableName: this.table,
        Item: withoutUndefined({ ...record, ...key, entityType }),
        ConditionExpression: fields.map((field) => `#${field} = :${field}`).join(' AND '),
        ExpressionAttributeNames: Object.fromEntries(fields.map((field) => [`#${field}`, field])),
        ExpressionAttributeValues: Object.fromEntries(fields.map((field) => [`:${field}`, expected[field]])),
      },
    };
  }

  /**
   * Runs a command once per Idempotency-Key. The first result is returned again even when the
   * command would now be refused, for example after a deadline. `step` must store the result with
   * `rememberResult` and read everything it decides on, because it can run again.
   */
  async runOnce<T extends object>(command: IdempotentCommand, step: () => Promise<T>): Promise<T> {
    return withOptimisticRetry(async () => {
      const earlier = await this.replay<T>(command);
      if (earlier) return earlier;
      try {
        return await step();
      } catch (error) {
        if (isContention(error)) throw error;
        // A parallel retry of this same command may have finished after the first look.
        const finished = await this.replay<T>(command);
        if (finished) return finished;
        throw error;
      }
    });
  }

  private async replay<T>(command: IdempotentCommand): Promise<T | undefined> {
    const stored = await this.read<{ requestHash: string; response: T }>(keys.idempotency(command.hash));
    if (!stored) return undefined;
    if (stored.requestHash !== command.requestHash) {
      throw new ReviewError(REVIEW_ERROR.IDEMPOTENCY_CONFLICT, 'This Idempotency-Key was used for a different request');
    }
    return stored.response;
  }

  rememberResult(command: IdempotentCommand, response: object, now: Date): TransactItem {
    return this.putNew(keys.idempotency(command.hash), ENTITY.IDEMPOTENCY, {
      requestHash: command.requestHash,
      response: withoutUndefined(response),
      createdAt: now.toISOString(),
      ttl: ttlAfter(now, IDEMPOTENCY_DAYS),
    });
  }

  /** Commits with the change it describes. Published from the table stream, or by the scheduled sweep. */
  outboxPut(event: OutboxEvent, correlationId: string, now: Date): TransactItem {
    const eventId = randomUUID();
    const createdAt = now.toISOString();
    const shard = Number.parseInt(eventId.slice(0, 8), 16) % OUTBOX_SHARDS;
    return this.putNew(keys.outbox(eventId), ENTITY.OUTBOX, {
      eventId,
      eventType: event.eventType,
      payload: withoutUndefined(event.payload),
      correlationId,
      createdAt,
      GSI2PK: gsi2.pendingOutbox(shard),
      GSI2SK: `${createdAt}#${eventId}`,
    });
  }

  auditPut(owner: string, entry: { action: string; actorUserId: string; detail?: object }, now: Date): TransactItem {
    const at = now.toISOString();
    return this.putNew(keys.audit(owner, at, randomUUID()), ENTITY.AUDIT, { ...entry, at });
  }

  protected async indexPage<T>(input: {
    partition: string;
    limit: number;
    ascending?: boolean;
    after?: string;
    /** Only sort keys greater than this. */
    greaterThan?: string;
  }): Promise<{ items: T[]; next?: string }> {
    // The position is a sort key inside the caller's own partition, so one extra row shows whether more follow.
    const lowerBound = input.ascending ? (input.after ?? input.greaterThan) : input.greaterThan;
    const upperBound = input.ascending ? undefined : input.after;
    const condition = lowerBound ? ' AND GSI1SK > :bound' : upperBound ? ' AND GSI1SK < :bound' : '';
    const page = await this.queryPage<Key & { GSI1SK: string }>({
      TableName: this.table,
      IndexName: 'GSI1',
      KeyConditionExpression: `GSI1PK = :partition${condition}`,
      ExpressionAttributeValues: {
        ':partition': input.partition,
        ...(condition ? { ':bound': lowerBound ?? upperBound } : {}),
      },
      ScanIndexForward: input.ascending === true,
      Limit: input.limit + 1,
    });
    const items = page.items.slice(0, input.limit);
    return {
      items: items.map((item) => toRecord<T>(item)),
      ...(page.items.length > input.limit ? { next: items[items.length - 1].GSI1SK } : {}),
    };
  }
}

export function withoutUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutUndefined) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined).map(([name, item]) => [name, withoutUndefined(item)]),
  ) as T;
}
