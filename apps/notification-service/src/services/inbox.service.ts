import { ForbiddenError, NotFoundError, ValidationError } from '@api-hub/utils';

import type { NotificationApp } from '../domain/constants';
import { EMPTY_INBOX_META, effectiveReadAt, type InboxMeta } from '../domain/inbox-state';
import { NotificationKeys, sha256, type InboxScope } from '../domain/keys';
import { getInboxRepository, type InboxRepository } from '../repositories/inbox.repository';
import type { ListInboxQuery, MarkReadCommand } from '../schemas/notifications.schema';
import type { NotificationItem, NotificationPage, NotificationReadResult, UnreadCount } from '../types/api-types';
import type { InboxItemRecord } from '../types/records';
import { getRecipientScopeService, type RecipientScopeService } from './recipient-scope.service';

const RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export class InboxService {
  constructor(
    private readonly inbox: InboxRepository = getInboxRepository(),
    private readonly scopes: Pick<RecipientScopeService, 'resolve'> = getRecipientScopeService(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async list(userId: string, query: ListInboxQuery): Promise<NotificationPage> {
    const scope = await this.scopeFor(userId, query.appId);
    const binding = cursorBinding(scope, query);
    const beforeSequence = query.nextToken ? decodeCursor(query.nextToken, binding) : undefined;
    const now = this.clock();
    // The first page refreshes a stale count; later pages reuse it.
    if (beforeSequence === undefined) await this.currentMeta(scope, now);
    const page = await this.inbox.list(
      scope,
      { category: query.category, unread: query.unread },
      { limit: query.limit, beforeSequence, now: now.toISOString() },
    );
    return {
      items: page.items.map((item) => toResponse(item, page.meta)),
      unreadCount: page.meta.unreadCount,
      ...(page.nextSequence === undefined ? {} : { nextToken: encodeCursor(page.nextSequence, binding) }),
    };
  }

  async unreadCount(userId: string, appId: NotificationApp): Promise<UnreadCount> {
    const now = this.clock();
    const meta = await this.currentMeta(await this.scopeFor(userId, appId), now);
    return { unreadCount: meta.unreadCount, asOf: now.toISOString() };
  }

  async markRead(userId: string, command: MarkReadCommand): Promise<NotificationReadResult> {
    const scope = await this.scopeFor(userId, command.appId);
    const result = await this.inbox.markRead(scope, command.notificationId, this.clock().toISOString());
    if (!result) throw new NotFoundError('Notification not found');
    return { notificationId: command.notificationId, ...result };
  }

  async markAllRead(userId: string, appId: NotificationApp): Promise<UnreadCount> {
    const now = this.clock().toISOString();
    const meta = await this.inbox.markAllRead(await this.scopeFor(userId, appId), now);
    return { unreadCount: meta.unreadCount, asOf: now };
  }

  private async scopeFor(userId: string, appId: NotificationApp): Promise<InboxScope> {
    const scope = await this.scopes.resolve(userId, appId);
    if (!scope) throw new ForbiddenError('No active access to this app');
    return scope;
  }

  /** Items expire without touching the counter, so an inbox in use is recounted once a day. */
  private async currentMeta(scope: InboxScope, now: Date): Promise<InboxMeta> {
    const meta = await this.inbox.getMeta(scope);
    if (!meta) return EMPTY_INBOX_META;
    const stale = now.getTime() - Date.parse(meta.reconciledAt) >= RECONCILE_INTERVAL_MS;
    return stale && meta.unreadCount > 0 ? this.inbox.reconcileUnread(scope, now.toISOString()) : meta;
  }
}

function toResponse(item: InboxItemRecord, meta: InboxMeta): NotificationItem {
  return {
    notificationId: item.notificationId,
    ruleCode: item.ruleCode,
    category: item.category,
    priority: item.priority,
    title: item.title,
    body: item.body,
    locale: item.locale,
    templateVersion: item.templateVersion,
    target: item.target,
    actionRequired: item.actionRequired,
    state: item.state,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    readAt: effectiveReadAt(item, meta),
  };
}

/** Ties a cursor to one inbox and one set of filters. */
function cursorBinding(scope: InboxScope, query: ListInboxQuery): string {
  return sha256(JSON.stringify([NotificationKeys.inboxPk(scope), query.category ?? '', query.unread ?? ''])).slice(0, 16);
}

function encodeCursor(sequence: number, binding: string): string {
  return Buffer.from(JSON.stringify([sequence, binding])).toString('base64url');
}

function decodeCursor(token: string, binding: string): number {
  try {
    const [sequence, bound] = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as [unknown, unknown];
    if (bound === binding && Number.isSafeInteger(sequence) && (sequence as number) > 0) return sequence as number;
  } catch {
    // Reported below with every other malformed token.
  }
  throw new ValidationError('nextToken is not valid for this request');
}

let service: InboxService | undefined;

export function getInboxService(): InboxService {
  service ??= new InboxService();
  return service;
}
