import { createHash } from 'crypto';

import { NOTIFICATION_APP, type NotificationApp } from './constants';

const SEQUENCE_WIDTH = 12;

/** Ids are encoded so a value containing `#` cannot reach another partition. */
function segment(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('Key segment must not be empty');
  return encodeURIComponent(trimmed);
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** One inbox: a user, in one app, acting in one role context. */
export interface InboxScope {
  userId: string;
  appId: NotificationApp;
  scopeId: string;
}

export const CUSTOMER_SCOPE_ID = 'customer';

export function customerScope(userId: string): InboxScope {
  return { userId, appId: NOTIFICATION_APP.CUSTOMER, scopeId: CUSTOMER_SCOPE_ID };
}

export function managerScope(userId: string, vendorId: string): InboxScope {
  return { userId, appId: NOTIFICATION_APP.PARTNER, scopeId: `manager:${vendorId}` };
}

export function staffScope(userId: string, vendorId: string, staffId: string): InboxScope {
  return { userId, appId: NOTIFICATION_APP.PARTNER, scopeId: `staff:${vendorId}:${staffId}` };
}

export function padSequence(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('Sequence must be a non-negative integer');
  return String(sequence).padStart(SEQUENCE_WIDTH, '0');
}

export const NotificationKeys = {
  inboxPk: (scope: InboxScope) =>
    `USER#${segment(scope.userId)}#APP#${segment(scope.appId)}#SCOPE#${segment(scope.scopeId)}`,
  inboxItemPrefix: 'N#',
  /** Ordered by the server-issued sequence, so sort order and read-all agree. */
  inboxItemSk: (sequence: number) => `N#${padSequence(sequence)}`,
  inboxLookupSk: (notificationId: string) => `ID#${segment(notificationId)}`,
  metaSk: 'META',

  installationPk: (appId: NotificationApp, installationId: string) =>
    `INSTALL#${segment(appId)}#${segment(installationId)}`,
  /** GSI1: active installations of one inbox scope. */
  activeInstallationsPk: (scope: InboxScope) => `ACTIVE_INSTALL#${NotificationKeys.inboxPk(scope)}`,

  /** The raw push token never appears in a key. */
  tokenOwnerPk: (appId: NotificationApp, token: string) => `TOKEN#${segment(appId)}#${sha256(token)}`,
  tokenOwnerSk: 'OWNER',

  dedupPk: (businessKey: string) => `DEDUP#${sha256(businessKey)}`,

  notificationPk: (notificationId: string) => `NOTIF#${segment(notificationId)}`,
  outboxSk: 'OUTBOX',

  /** Everything said about one subject, such as one visit or one proposal, across inboxes. */
  threadPk: (threadKey: string) => `THREAD#${sha256(threadKey)}`,
  threadInboxPrefix: 'INBOX#',
  threadInboxSk: (scope: InboxScope) => `INBOX#${sha256(NotificationKeys.inboxPk(scope))}`,
  threadClosedSk: 'CLOSED',

  /** GSI1: a notification planned for later. */
  intentPk: (intentKey: string) => `INTENT#${sha256(intentKey)}`,
  intentDuePk: (shard: number) => `INTENT_DUE#${shard}`,
  scheduleRunPk: (ruleCode: string, date: string) => `SCHEDULE_RUN#${segment(ruleCode)}#${segment(date)}`,

  deliverySk: (installationId: string, tokenGeneration: number) =>
    `DEV#${segment(installationId)}#${padSequence(tokenGeneration)}`,

  /** GSI1: pending work, split across shards to avoid one hot partition. */
  outboxDuePk: (shard: number) => `OUTBOX_DUE#${shard}`,
  receiptDuePk: (shard: number) => `RECEIPT_DUE#${shard}`,
  dueSk: (dueAtIso: string, id: string) => `${dueAtIso}#${segment(id)}`,
};

export function shardOf(id: string, shardCount: number): number {
  return parseInt(sha256(id).slice(0, 8), 16) % shardCount;
}

/** Identity of a business fact for one recipient. Two routes emitting the same transition collapse here. */
export function businessKey(ruleCode: string, scope: InboxScope, ...facts: Array<string | number>): string {
  return JSON.stringify([ruleCode, scope.userId, scope.appId, scope.scopeId, ...facts.map(String)]);
}
