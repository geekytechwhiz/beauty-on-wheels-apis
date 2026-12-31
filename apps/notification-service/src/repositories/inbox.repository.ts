import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import {
  DEDUP_RETENTION_DAYS,
  DELIVERY_RETENTION_DAYS,
  DUE_SHARD_COUNT,
  ENTITY_TYPE,
  INBOX_RETENTION_DAYS,
  NOTIFICATION_STATE,
  OUTBOX_STATUS,
  SUPPRESSION_REASON,
  type NotificationCategory,
  type NotificationPriority,
  type NotificationState,
  type SuppressionReason,
} from '../domain/constants';
import {
  EMPTY_INBOX_META,
  afterCreate,
  afterMarkRead,
  afterReadAll,
  effectiveReadAt,
  isUnread,
  type InboxMeta,
} from '../domain/inbox-state';
import { NotificationKeys, shardOf, type InboxScope } from '../domain/keys';
import type { NotificationTarget, NotificationThread } from '../domain/rules';
import type {
  DedupRecord,
  InboxItemRecord,
  InboxLookupRecord,
  InboxMetaRecord,
  OutboxRecord,
  ThreadClosedRecord,
  ThreadRecord,
} from '../types/records';
import { addDays, epochSeconds, withOptimisticRetry } from './contention';

const PAGE_SIZE = 50;
/** Upper bound on items examined for one filtered page. The cursor continues from there. */
const MAX_PAGES_PER_LIST = 6;
const MAX_SEQUENCE = 999_999_999_999;

export interface CreateNotificationInput {
  notificationId: string;
  scope: InboxScope;
  businessKey: string;
  ruleCode: string;
  category: NotificationCategory;
  priority: NotificationPriority;
  title: string;
  body: string;
  locale: string;
  templateCode: string;
  templateVersion: number;
  target: NotificationTarget;
  actionRequired: boolean;
  respectsQuietHours: boolean;
  pushExpiresAt: string;
  /** False: inbox item only. */
  push?: boolean;
  thread?: NotificationThread;
  correlationId?: string;
  now: string;
}

type TransactItems = NonNullable<Parameters<BaseRepository['transactWrite']>[0]['TransactItems']>;

export type CreateResult =
  | { created: true; notificationId: string }
  | { created: false; notificationId: string }
  | { created: false; reason: SuppressionReason };

export interface InboxFilter {
  category?: NotificationCategory;
  unread?: boolean;
}

export interface InboxPage {
  items: InboxItemRecord[];
  meta: InboxMeta;
  /** Continue below this sequence. Absent at the end of the inbox. */
  nextSequence?: number;
}

export class InboxRepository extends BaseRepository {
  async getMeta(scope: InboxScope): Promise<InboxMetaRecord | null> {
    return this.get<InboxMetaRecord>(
      env.TABLE_NAME,
      { PK: NotificationKeys.inboxPk(scope), SK: NotificationKeys.metaSk },
      { consistent: true },
    );
  }

  /**
   * Writes the dedup guard, inbox item, lookup, counter and dispatch outbox together, so a
   * crash cannot leave an item without its count or its push. In a thread, the previous item
   * is marked superseded and its unsent push is dropped in the same write.
   */
  async create(input: CreateNotificationInput): Promise<CreateResult> {
    const dedupKey = { PK: NotificationKeys.dedupPk(input.businessKey), SK: NotificationKeys.metaSk };
    return withOptimisticRetry<CreateResult>(async () => {
      const existing = await this.get<DedupRecord>(env.TABLE_NAME, dedupKey, { consistent: true });
      if (existing) return { created: false, notificationId: existing.notificationId };

      const thread = input.thread ? await this.threadWrites(input, input.thread) : undefined;
      if (thread && 'reason' in thread) return { created: false, reason: thread.reason };

      const meta = await this.getMeta(input.scope);
      const next = afterCreate(meta ?? EMPTY_INBOX_META);
      const dedup: DedupRecord = {
        ...dedupKey,
        entityType: ENTITY_TYPE.DEDUP,
        notificationId: input.notificationId,
        ruleCode: input.ruleCode,
        createdAt: input.now,
        ttl: epochSeconds(addDays(input.now, DEDUP_RETENTION_DAYS)),
      };
      const item = this.toItem(input, next.sequence);
      const lookup: InboxLookupRecord = {
        PK: item.PK,
        SK: NotificationKeys.inboxLookupSk(input.notificationId),
        entityType: ENTITY_TYPE.INBOX_LOOKUP,
        notificationId: input.notificationId,
        sequence: next.sequence,
        ttl: item.ttl,
      };
      const absent = 'attribute_not_exists(PK)';
      await this.transactWrite({
        TransactItems: [
          { Put: { TableName: env.TABLE_NAME, Item: dedup, ConditionExpression: absent } },
          this.metaWrite(input.scope, meta, next, input.now),
          { Put: { TableName: env.TABLE_NAME, Item: item, ConditionExpression: absent } },
          { Put: { TableName: env.TABLE_NAME, Item: lookup, ConditionExpression: absent } },
          ...(input.push === false
            ? []
            : [{ Put: { TableName: env.TABLE_NAME, Item: this.toOutbox(input), ConditionExpression: absent } }]),
          ...(thread ? thread.writes(next.sequence) : []),
        ],
      });
      return { created: true, notificationId: input.notificationId };
    });
  }

  /**
   * The owner says the subject is finished: ends its notifications in every inbox and drops
   * their unsent pushes. Reading state is not changed. Safe to repeat, and safe to run before
   * the notification it ends arrives.
   */
  async closeThread(input: {
    key: string;
    order: number;
    now: string;
    /** End it only when this was the one thing it was about. */
    onlySubject?: string;
  }): Promise<number> {
    const PK = NotificationKeys.threadPk(input.key);
    if (!input.onlySubject) {
      const marker: ThreadClosedRecord = {
        PK,
        SK: NotificationKeys.threadClosedSk,
        entityType: ENTITY_TYPE.THREAD_CLOSED,
        order: input.order,
        closedAt: input.now,
        ttl: epochSeconds(addDays(input.now, INBOX_RETENTION_DAYS)),
      };
      await withOptimisticRetry(async () => {
        const current = await this.get<ThreadClosedRecord>(env.TABLE_NAME, { PK, SK: marker.SK }, { consistent: true });
        if (current && current.order >= input.order) return;
        await this.transactWrite({
          TransactItems: [{
            Put: {
              TableName: env.TABLE_NAME,
              Item: marker,
              ConditionExpression: 'attribute_not_exists(PK) OR #order < :order',
              ExpressionAttributeNames: { '#order': 'order' },
              ExpressionAttributeValues: { ':order': input.order },
            },
          }],
        });
      });
    }
    const pointers = await this.queryAll<ThreadRecord>({
      TableName: env.TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': PK, ':prefix': NotificationKeys.threadInboxPrefix },
      ConsistentRead: true,
    });
    let closed = 0;
    for (const pointer of pointers) {
      if (pointer.order > input.order) continue;
      if (input.onlySubject && !(pointer.subjects ?? []).every((subject) => subject === input.onlySubject)) continue;
      await withOptimisticRetry(async () => {
        const writes = await this.endWrites(pointer, NOTIFICATION_STATE.RESOLVED, input.now);
        if (writes.length === 0) return;
        await this.transactWrite({ TransactItems: writes });
        closed += 1;
      });
    }
    return closed;
  }

  private async threadWrites(
    input: CreateNotificationInput,
    thread: NotificationThread,
  ): Promise<{ reason: SuppressionReason } | { writes: (sequence: number) => TransactItems }> {
    const PK = NotificationKeys.threadPk(thread.key);
    const SK = NotificationKeys.threadInboxSk(input.scope);
    const [closed, previous] = await Promise.all([
      this.get<ThreadClosedRecord>(env.TABLE_NAME, { PK, SK: NotificationKeys.threadClosedSk }, { consistent: true }),
      this.get<ThreadRecord>(env.TABLE_NAME, { PK, SK }, { consistent: true }),
    ]);
    if (closed && closed.order >= thread.order) return { reason: SUPPRESSION_REASON.RESOLVED };
    if (previous && previous.order > thread.order) return { reason: SUPPRESSION_REASON.SUPERSEDED };
    const ended = previous ? await this.endWrites(previous, NOTIFICATION_STATE.SUPERSEDED, input.now) : [];

    const writes = (sequence: number): TransactItems => {
      const pointer: ThreadRecord = {
        PK,
        SK,
        entityType: ENTITY_TYPE.THREAD,
        notificationId: input.notificationId,
        inboxPk: NotificationKeys.inboxPk(input.scope),
        sequence,
        order: thread.order,
        subjects: thread.subjects,
        ttl: epochSeconds(addDays(input.now, INBOX_RETENTION_DAYS)),
      };
      return [
        {
          Put: {
            TableName: env.TABLE_NAME,
            Item: pointer,
            ...(previous
              ? {
                  ConditionExpression: 'notificationId = :previous',
                  ExpressionAttributeValues: { ':previous': previous.notificationId },
                }
              : { ConditionExpression: 'attribute_not_exists(PK)' }),
          },
        },
        {
          ConditionCheck: {
            TableName: env.TABLE_NAME,
            Key: { PK, SK: NotificationKeys.threadClosedSk },
            ConditionExpression: 'attribute_not_exists(PK) OR #order < :order',
            ExpressionAttributeNames: { '#order': 'order' },
            ExpressionAttributeValues: { ':order': thread.order },
          },
        },
        ...ended,
      ];
    };
    return { writes };
  }

  /** Empty when the item is gone or already ended. */
  private async endWrites(
    pointer: ThreadRecord,
    state: Exclude<NotificationState, 'active'>,
    now: string,
  ): Promise<TransactItems> {
    const itemKey = { PK: pointer.inboxPk, SK: NotificationKeys.inboxItemSk(pointer.sequence) };
    const outboxKey = { PK: NotificationKeys.notificationPk(pointer.notificationId), SK: NotificationKeys.outboxSk };
    const [item, outbox] = await Promise.all([
      this.get<InboxItemRecord>(env.TABLE_NAME, itemKey, { consistent: true }),
      this.get<OutboxRecord>(env.TABLE_NAME, outboxKey, { consistent: true }),
    ]);
    const active = item?.state === NOTIFICATION_STATE.ACTIVE;
    const unsent = outbox && outbox.status !== OUTBOX_STATUS.COMPLETED;
    return [
      ...(active
        ? [{
            Update: {
              TableName: env.TABLE_NAME,
              Key: itemKey,
              UpdateExpression: 'SET #state = :state',
              ConditionExpression: '#state = :active',
              ExpressionAttributeNames: { '#state': 'state' },
              ExpressionAttributeValues: { ':state': state, ':active': NOTIFICATION_STATE.ACTIVE },
            },
          }]
        : []),
      ...(unsent
        ? [{
            Update: {
              TableName: env.TABLE_NAME,
              Key: outboxKey,
              UpdateExpression: 'SET #status = :completed, outcome = :outcome, updatedAt = :now REMOVE GSI1PK, GSI1SK',
              ConditionExpression: '#status <> :completed AND attribute_exists(PK)',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':completed': OUTBOX_STATUS.COMPLETED, ':outcome': state, ':now': now },
            },
          }]
        : []),
    ];
  }

  /** Newest first. Expired items are hidden here because TTL deletion can lag by days. */
  async list(
    scope: InboxScope,
    filter: InboxFilter,
    options: { limit: number; beforeSequence?: number; now: string },
  ): Promise<InboxPage> {
    const meta: InboxMeta = (await this.getMeta(scope)) ?? EMPTY_INBOX_META;
    const PK = NotificationKeys.inboxPk(scope);
    const items: InboxItemRecord[] = [];
    let startKey = options.beforeSequence === undefined
      ? undefined
      : { PK, SK: NotificationKeys.inboxItemSk(options.beforeSequence) } as Record<string, unknown>;

    for (let page = 0; page < MAX_PAGES_PER_LIST; page += 1) {
      const result = await this.queryPage<InboxItemRecord>({
        TableName: env.TABLE_NAME,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: { ':pk': PK, ':prefix': NotificationKeys.inboxItemPrefix },
        ScanIndexForward: false,
        ConsistentRead: true,
        Limit: PAGE_SIZE,
        ExclusiveStartKey: startKey,
      });
      for (const [index, item] of result.items.entries()) {
        // Everything from here down was covered by a read-all.
        if (filter.unread && item.sequence <= meta.readThroughSequence) return { items, meta };
        if (!this.matches(item, filter, meta, options.now)) continue;
        items.push(item);
        if (items.length === options.limit) {
          const more = index < result.items.length - 1 || result.lastEvaluatedKey !== undefined;
          return { items, meta, ...(more ? { nextSequence: item.sequence } : {}) };
        }
      }
      if (!result.lastEvaluatedKey) return { items, meta };
      startKey = result.lastEvaluatedKey;
      const last = result.items[result.items.length - 1];
      if (page === MAX_PAGES_PER_LIST - 1 && last) return { items, meta, nextSequence: last.sequence };
    }
    return { items, meta };
  }

  /** Null when the notification is not in this inbox or has expired. */
  async markRead(
    scope: InboxScope,
    notificationId: string,
    now: string,
  ): Promise<{ readAt: string; unreadCount: number } | null> {
    const PK = NotificationKeys.inboxPk(scope);
    return withOptimisticRetry(async () => {
      const lookup = await this.get<InboxLookupRecord>(
        env.TABLE_NAME,
        { PK, SK: NotificationKeys.inboxLookupSk(notificationId) },
        { consistent: true },
      );
      if (!lookup) return null;
      const itemKey = { PK, SK: NotificationKeys.inboxItemSk(lookup.sequence) };
      // Meta first: a read-all that lands after this read fails the version condition below.
      const meta = await this.getMeta(scope);
      const item = await this.get<InboxItemRecord>(env.TABLE_NAME, itemKey, { consistent: true });
      if (!meta || !item || item.expiresAt <= now) return null;

      const next = afterMarkRead(item, meta);
      if (!next) return { readAt: effectiveReadAt(item, meta) ?? now, unreadCount: meta.unreadCount };
      await this.transactWrite({
        TransactItems: [
          this.metaWrite(scope, meta, next, now),
          {
            Update: {
              TableName: env.TABLE_NAME,
              Key: itemKey,
              UpdateExpression: 'SET readAt = :now',
              ConditionExpression: 'attribute_exists(PK) AND attribute_not_exists(readAt)',
              ExpressionAttributeValues: { ':now': now },
            },
          },
        ],
      });
      return { readAt: now, unreadCount: next.unreadCount };
    });
  }

  /** Marks everything issued up to this moment as read. Later arrivals stay unread. */
  async markAllRead(scope: InboxScope, now: string): Promise<InboxMeta> {
    return withOptimisticRetry(async () => {
      const meta = await this.getMeta(scope);
      const next = meta ? afterReadAll(meta, now) : undefined;
      if (!next) return meta ?? EMPTY_INBOX_META;
      await this.transactWrite({ TransactItems: [this.metaWrite(scope, meta, next, now)] });
      return next;
    });
  }

  /** Recounts unread, unexpired items. Needed because expiry does not touch the counter. */
  async reconcileUnread(scope: InboxScope, now: string): Promise<InboxMeta> {
    return withOptimisticRetry(async () => {
      const meta = await this.getMeta(scope);
      if (!meta) return EMPTY_INBOX_META;
      const candidates = await this.queryAll<InboxItemRecord>({
        TableName: env.TABLE_NAME,
        KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':pk': NotificationKeys.inboxPk(scope),
          ':from': NotificationKeys.inboxItemSk(meta.readThroughSequence + 1),
          ':to': NotificationKeys.inboxItemSk(MAX_SEQUENCE),
        },
        ConsistentRead: true,
      });
      const unreadCount = candidates.filter((item) => isUnread(item, meta) && item.expiresAt > now).length;
      const next: InboxMeta = { ...meta, unreadCount, version: meta.version + 1 };
      await this.transactWrite({ TransactItems: [this.metaWrite(scope, meta, next, now, now)] });
      return next;
    });
  }

  private matches(item: InboxItemRecord, filter: InboxFilter, meta: InboxMeta, now: string): boolean {
    if (item.expiresAt <= now) return false;
    if (filter.category && item.category !== filter.category) return false;
    return filter.unread === undefined || isUnread(item, meta) === filter.unread;
  }

  private metaWrite(
    scope: InboxScope,
    previous: InboxMetaRecord | null,
    next: InboxMeta,
    now: string,
    reconciledAt = previous?.reconciledAt ?? now,
  ) {
    const Item: InboxMetaRecord = {
      ...next,
      PK: NotificationKeys.inboxPk(scope),
      SK: NotificationKeys.metaSk,
      entityType: ENTITY_TYPE.INBOX_META,
      reconciledAt,
      updatedAt: now,
    };
    return {
      Put: {
        TableName: env.TABLE_NAME,
        Item,
        ...(previous
          ? {
              ConditionExpression: '#version = :version',
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':version': previous.version },
            }
          : { ConditionExpression: 'attribute_not_exists(PK)' }),
      },
    };
  }

  private toItem(input: CreateNotificationInput, sequence: number): InboxItemRecord {
    const expiresAt = addDays(input.now, INBOX_RETENTION_DAYS);
    return {
      ...input.scope,
      PK: NotificationKeys.inboxPk(input.scope),
      SK: NotificationKeys.inboxItemSk(sequence),
      entityType: ENTITY_TYPE.INBOX_ITEM,
      notificationId: input.notificationId,
      sequence,
      ruleCode: input.ruleCode,
      category: input.category,
      priority: input.priority,
      title: input.title,
      body: input.body,
      locale: input.locale,
      templateCode: input.templateCode,
      templateVersion: input.templateVersion,
      target: input.target,
      actionRequired: input.actionRequired,
      state: NOTIFICATION_STATE.ACTIVE,
      createdAt: input.now,
      expiresAt,
      ttl: epochSeconds(expiresAt),
    };
  }

  private toOutbox(input: CreateNotificationInput): OutboxRecord {
    return {
      ...input.scope,
      PK: NotificationKeys.notificationPk(input.notificationId),
      SK: NotificationKeys.outboxSk,
      entityType: ENTITY_TYPE.OUTBOX,
      notificationId: input.notificationId,
      ruleCode: input.ruleCode,
      category: input.category,
      priority: input.priority,
      title: input.title,
      body: input.body,
      target: input.target,
      respectsQuietHours: input.respectsQuietHours,
      status: OUTBOX_STATUS.PENDING,
      dueAt: input.now,
      pushExpiresAt: input.pushExpiresAt,
      correlationId: input.correlationId,
      createdAt: input.now,
      updatedAt: input.now,
      GSI1PK: NotificationKeys.outboxDuePk(shardOf(input.notificationId, DUE_SHARD_COUNT)),
      GSI1SK: NotificationKeys.dueSk(input.now, input.notificationId),
      ttl: epochSeconds(addDays(input.now, DELIVERY_RETENTION_DAYS)),
    };
  }
}

let repository: InboxRepository | undefined;

export function getInboxRepository(): InboxRepository {
  repository ??= new InboxRepository();
  return repository;
}
