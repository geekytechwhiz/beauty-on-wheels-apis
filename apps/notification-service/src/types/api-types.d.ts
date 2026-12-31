/**
 * Runtime JSON contracts for the notification service.
 * Enum values are camelCase.
 */

export type NotificationAppId = 'customer' | 'partner';
export type NotificationCategoryName =
  | 'washes'
  | 'subscriptions'
  | 'payments'
  | 'support'
  | 'offers'
  | 'operations'
  | 'proposals'
  | 'workforce'
  | 'capacity'
  | 'business'
  | 'availability'
  | 'work'
  | 'issues';

export interface DeviceRegistrationRequest {
  appId: NotificationAppId;
  platform: 'ios' | 'android';
  permissionStatus: 'granted' | 'denied' | 'undetermined';
  expoPushToken?: string;
  expoProjectId: string;
  appVersion: string;
  locale?: string;
}

/** The push token is never returned. */
export interface DeviceRegistration {
  installationId: string;
  appId: NotificationAppId;
  status: 'active' | 'inboxOnly' | 'revoked';
  tokenGeneration: number;
}

export interface NotificationTargetRef {
  /** Logical route. Each app maps it to its own screen and ignores keys it does not know. */
  routeKey: string;
  resourceId?: string;
  secondaryId?: string;
}

export interface NotificationItem {
  notificationId: string;
  ruleCode: string;
  category: NotificationCategoryName;
  priority: 'critical' | 'high' | 'normal' | 'low' | 'promotional';
  title: string;
  body: string;
  locale: string;
  templateVersion: number;
  target: NotificationTargetRef;
  actionRequired: boolean;
  state: 'active' | 'resolved' | 'superseded';
  createdAt: string;
  expiresAt: string;
  readAt?: string;
}

export interface NotificationPage {
  items: NotificationItem[];
  unreadCount: number;
  nextToken?: string;
}

export interface UnreadCount {
  unreadCount: number;
  asOf: string;
}

export interface NotificationReadResult {
  notificationId: string;
  readAt: string;
  unreadCount: number;
}
