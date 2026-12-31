import type {
  DeliveryStatus,
  DevicePlatform,
  ENTITY_TYPE,
  InstallationStatus,
  NotificationApp,
  NotificationCategory,
  NotificationPriority,
  NotificationState,
  OutboxStatus,
  PermissionStatus,
  SuppressionReason,
} from '../domain/constants';
import type { InboxMeta } from '../domain/inbox-state';
import type { InboxScope } from '../domain/keys';
import type { NotificationTarget } from '../domain/rules';

interface TableKey {
  PK: string;
  SK: string;
}

export interface InboxItemRecord extends TableKey, InboxScope {
  entityType: typeof ENTITY_TYPE.INBOX_ITEM;
  notificationId: string;
  sequence: number;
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
  state: NotificationState;
  createdAt: string;
  expiresAt: string;
  readAt?: string;
  ttl: number;
}

export interface InboxLookupRecord extends TableKey {
  entityType: typeof ENTITY_TYPE.INBOX_LOOKUP;
  notificationId: string;
  sequence: number;
  ttl: number;
}

export interface InboxMetaRecord extends TableKey, InboxMeta {
  entityType: typeof ENTITY_TYPE.INBOX_META;
  /** Last time the count was recomputed from the items, which corrects for expiry. */
  reconciledAt: string;
  updatedAt: string;
}

export interface DedupRecord extends TableKey {
  entityType: typeof ENTITY_TYPE.DEDUP;
  notificationId: string;
  ruleCode: string;
  createdAt: string;
  ttl: number;
}

export interface OutboxRecord extends TableKey, InboxScope {
  entityType: typeof ENTITY_TYPE.OUTBOX;
  notificationId: string;
  ruleCode: string;
  category: NotificationCategory;
  priority: NotificationPriority;
  title: string;
  body: string;
  target: NotificationTarget;
  respectsQuietHours: boolean;
  status: OutboxStatus;
  outcome?: SuppressionReason | 'attempted';
  dueAt: string;
  /** No push is sent after this time. */
  pushExpiresAt: string;
  correlationId?: string;
  createdAt: string;
  updatedAt: string;
  /** Present only while pending. */
  GSI1PK?: string;
  GSI1SK?: string;
  ttl: number;
}

/** The newest notification about one subject in one inbox. */
export interface ThreadRecord extends TableKey {
  entityType: typeof ENTITY_TYPE.THREAD;
  notificationId: string;
  inboxPk: string;
  sequence: number;
  /** Position of the source change. A lower one arrived late and is not shown. */
  order: number;
  /** Items grouped into the notification, when a change to one of them can end it. */
  subjects?: string[];
  ttl: number;
}

/** A notification planned for later. The source event is kept, so it is decided again when it is due. */
export interface IntentRecord extends TableKey {
  entityType: typeof ENTITY_TYPE.INTENT;
  intentId: string;
  ruleCode: string;
  payload: unknown;
  status: OutboxStatus;
  outcome?: string;
  dueAt: string;
  expiresAt: string;
  correlationId?: string;
  createdAt: string;
  updatedAt: string;
  /** Present only while pending. */
  GSI1PK?: string;
  GSI1SK?: string;
  ttl: number;
}

/** One daily run of one clock rule. */
export interface ScheduleRunRecord extends TableKey {
  entityType: typeof ENTITY_TYPE.SCHEDULE_RUN;
  ruleCode: string;
  date: string;
  status: 'running' | 'completed';
  attemptCount: number;
  leaseUntil?: string;
  created?: number;
  startedAt: string;
  completedAt?: string;
  ttl: number;
}

/** Written when the owner reports the subject finished, even if that arrives before the notification. */
export interface ThreadClosedRecord extends TableKey {
  entityType: typeof ENTITY_TYPE.THREAD_CLOSED;
  order: number;
  closedAt: string;
  ttl: number;
}

export interface InstallationRecord extends TableKey, InboxScope {
  entityType: typeof ENTITY_TYPE.INSTALLATION;
  installationId: string;
  platform: DevicePlatform;
  permissionStatus: PermissionStatus;
  status: InstallationStatus;
  expoProjectId: string;
  appVersion: string;
  locale?: string;
  /** Never logged or returned. */
  pushToken?: string;
  tokenGeneration: number;
  version: number;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string;
  /** Present only while the installation can receive a push. */
  GSI1PK?: string;
  GSI1SK?: string;
}

export interface TokenOwnerRecord extends TableKey {
  entityType: typeof ENTITY_TYPE.TOKEN_OWNER;
  installationId: string;
  tokenGeneration: number;
  updatedAt: string;
}

export interface DeliveryRecord extends TableKey {
  entityType: typeof ENTITY_TYPE.DELIVERY;
  notificationId: string;
  installationId: string;
  appId: NotificationApp;
  tokenGeneration: number;
  status: DeliveryStatus;
  attemptCount: number;
  leaseUntil?: string;
  ticketId?: string;
  errorCode?: string;
  acceptedAt?: string;
  createdAt: string;
  updatedAt: string;
  /** Present only while a receipt is awaited. */
  GSI1PK?: string;
  GSI1SK?: string;
  ttl: number;
}
