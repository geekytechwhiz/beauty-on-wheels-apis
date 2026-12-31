export const NOTIFICATION_APP = {
  CUSTOMER: 'customer',
  PARTNER: 'partner',
} as const;
export type NotificationApp = (typeof NOTIFICATION_APP)[keyof typeof NOTIFICATION_APP];

export const DEVICE_PLATFORM = {
  IOS: 'ios',
  ANDROID: 'android',
} as const;
export type DevicePlatform = (typeof DEVICE_PLATFORM)[keyof typeof DEVICE_PLATFORM];

export const PERMISSION_STATUS = {
  GRANTED: 'granted',
  DENIED: 'denied',
  UNDETERMINED: 'undetermined',
} as const;
export type PermissionStatus = (typeof PERMISSION_STATUS)[keyof typeof PERMISSION_STATUS];

export const INSTALLATION_STATUS = {
  /** Has a usable push token and OS permission. */
  ACTIVE: 'active',
  /** Registered, but push cannot be sent (no token or permission). The inbox still works. */
  INBOX_ONLY: 'inboxOnly',
  REVOKED: 'revoked',
} as const;
export type InstallationStatus = (typeof INSTALLATION_STATUS)[keyof typeof INSTALLATION_STATUS];

export const NOTIFICATION_CATEGORY = {
  WASHES: 'washes',
  SUBSCRIPTIONS: 'subscriptions',
  PAYMENTS: 'payments',
  SUPPORT: 'support',
  OFFERS: 'offers',
  OPERATIONS: 'operations',
  PROPOSALS: 'proposals',
  WORKFORCE: 'workforce',
  CAPACITY: 'capacity',
  BUSINESS: 'business',
  AVAILABILITY: 'availability',
  WORK: 'work',
  ISSUES: 'issues',
} as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORY)[keyof typeof NOTIFICATION_CATEGORY];

export const NOTIFICATION_PRIORITY = {
  CRITICAL: 'critical',
  HIGH: 'high',
  NORMAL: 'normal',
  LOW: 'low',
  PROMOTIONAL: 'promotional',
} as const;
export type NotificationPriority = (typeof NOTIFICATION_PRIORITY)[keyof typeof NOTIFICATION_PRIORITY];

export const NOTIFICATION_STATE = {
  ACTIVE: 'active',
  RESOLVED: 'resolved',
  SUPERSEDED: 'superseded',
} as const;
export type NotificationState = (typeof NOTIFICATION_STATE)[keyof typeof NOTIFICATION_STATE];

/** Logical route keys. Each app maps them to its own navigator; a push never carries a URL. */
export const ROUTE_KEY = {
  CUSTOMER_PLAN: 'customerPlan',
  CUSTOMER_PLAN_PAYMENT: 'customerPlanPayment',
  CUSTOMER_UPCOMING_WASHES: 'customerUpcomingWashes',
  /** `resourceId` is the visit, `secondaryId` its plan. */
  CUSTOMER_VISIT: 'customerVisit',
  CUSTOMER_VISIT_REVIEW: 'customerVisitReview',
  MANAGER_PROPOSAL: 'managerProposal',
  MANAGER_COMMITMENT: 'managerCommitment',
  MANAGER_CAPACITY: 'managerCapacity',
  /** `resourceId` is the civil date. */
  MANAGER_PLANNING: 'managerPlanning',
  MANAGER_TODAY: 'managerToday',
  MANAGER_WORKFORCE: 'managerWorkforce',
  MANAGER_CREW: 'managerCrew',
  MANAGER_EXCEPTIONS: 'managerExceptions',
  MANAGER_ISSUE: 'managerIssue',
  /** `resourceId` is the visit a quality case is about. */
  MANAGER_VISIT: 'managerVisit',
  CREW_AVAILABILITY: 'crewAvailability',
  CREW_SCHEDULE: 'crewSchedule',
  CREW_TODAY: 'crewToday',
  CREW_ISSUE: 'crewIssue',
} as const;
export type RouteKey = (typeof ROUTE_KEY)[keyof typeof ROUTE_KEY];

export const DELIVERY_STATUS = {
  PENDING: 'pending',
  /** Claimed by a worker. If the lease lapses here the send outcome is unknown. */
  SENDING: 'sending',
  /** The provider returned a ticket. This does not mean the device received the push. */
  PROVIDER_ACCEPTED: 'providerAccepted',
  /** The receipt says the push was handed to FCM/APNs. Still not proof of delivery. */
  HANDED_OFF: 'handedOff',
  FAILED: 'failed',
  AMBIGUOUS: 'ambiguous',
  SUPPRESSED: 'suppressed',
  UNKNOWN: 'unknown',
} as const;
export type DeliveryStatus = (typeof DELIVERY_STATUS)[keyof typeof DELIVERY_STATUS];

export const OUTBOX_STATUS = {
  /** Waiting for its due time; indexed for the relay. */
  PENDING: 'pending',
  QUEUED: 'queued',
  COMPLETED: 'completed',
} as const;
export type OutboxStatus = (typeof OUTBOX_STATUS)[keyof typeof OUTBOX_STATUS];

export const SUPPRESSION_REASON = {
  INGEST_DISABLED: 'ingestDisabled',
  RULE_DISABLED: 'ruleDisabled',
  SHADOW: 'shadow',
  EXPIRED: 'expired',
  PUSH_DISABLED: 'pushDisabled',
  /** Live sending is limited to named pilot users. */
  OUTSIDE_AUDIENCE: 'outsideAudience',
  PREFERENCE_OFF: 'preferenceOff',
  NO_ACTIVE_DEVICE: 'noActiveDevice',
  STALE_TOKEN: 'staleToken',
  SCOPE_REVOKED: 'scopeRevoked',
  /** Nobody can receive it: no active manager, crew member or linked account. */
  NO_RECIPIENT: 'noRecipient',
  /** The source event does not call for this notification. */
  NOT_APPLICABLE: 'notApplicable',
  /** Its moment has passed, for example a past service date. */
  NOT_ACTIONABLE: 'notActionable',
  /** Reported in the daily summary instead. */
  CONSOLIDATED: 'consolidated',
  /** Migration, backfill or an old event delivered again. */
  REPLAY: 'replay',
  /** A newer notification about the same thing exists. */
  SUPERSEDED: 'superseded',
  /** The task was finished before the notification was created or sent. */
  RESOLVED: 'resolved',
} as const;
export type SuppressionReason = (typeof SUPPRESSION_REASON)[keyof typeof SUPPRESSION_REASON];

/** Dynamo discriminators: PascalCase by the platform wire-format rule. */
export const ENTITY_TYPE = {
  INBOX_ITEM: 'NotificationInboxItem',
  INBOX_LOOKUP: 'NotificationInboxLookup',
  INBOX_META: 'NotificationInboxMeta',
  INSTALLATION: 'NotificationInstallation',
  TOKEN_OWNER: 'NotificationTokenOwner',
  DEDUP: 'NotificationDedup',
  OUTBOX: 'NotificationDispatchOutbox',
  DELIVERY: 'NotificationDelivery',
  THREAD: 'NotificationThread',
  THREAD_CLOSED: 'NotificationThreadClosed',
  INTENT: 'NotificationIntent',
  SCHEDULE_RUN: 'NotificationScheduleRun',
} as const;

export const DEFAULT_LOCALE = 'en-IN';
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
export const INBOX_RETENTION_DAYS = 90;
export const DEDUP_RETENTION_DAYS = 400;
export const DELIVERY_RETENTION_DAYS = 60;
export const DUE_SHARD_COUNT = 4;
/** An event older than this is history, not news. */
export const MAX_EVENT_AGE_HOURS = 72;
