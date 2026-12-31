import type { NotificationApp } from '../domain/constants';

export interface PushMessage {
  pushToken: string;
  title: string;
  body: string;
  /** Seconds the push service may hold the message for an offline device. */
  ttlSeconds: number;
  priority: 'default' | 'high';
  /** Ids and a logical route only. The app fetches details after it has authorised the user. */
  data: {
    schemaVersion: 1;
    notificationId: string;
    routeKey: string;
    resourceId?: string;
    secondaryId?: string;
  };
}

export const SEND_OUTCOME = {
  ACCEPTED: 'accepted',
  /** Known not to have been sent: rate limit or a provider 5xx response. */
  RETRYABLE: 'retryable',
  INVALID_DEVICE: 'invalidDevice',
  PERMANENT: 'permanent',
  /** Credentials or project configuration. Not a fault of the message. */
  MISCONFIGURED: 'misconfigured',
  /** No answer: it may or may not have been sent. */
  AMBIGUOUS: 'ambiguous',
} as const;

export type SendResult =
  | { outcome: typeof SEND_OUTCOME.ACCEPTED; ticketId: string }
  | { outcome: Exclude<(typeof SEND_OUTCOME)[keyof typeof SEND_OUTCOME], 'accepted'>; errorCode: string };

export const RECEIPT_OUTCOME = {
  HANDED_OFF: 'handedOff',
  INVALID_DEVICE: 'invalidDevice',
  FAILED: 'failed',
} as const;

export interface PushReceipt {
  outcome: (typeof RECEIPT_OUTCOME)[keyof typeof RECEIPT_OUTCOME];
  errorCode?: string;
}

/** Each app has its own provider project and credentials, so a batch never mixes apps. */
export interface PushProvider {
  /** One result per message, in the same order. */
  sendBatch(appId: NotificationApp, messages: PushMessage[]): Promise<SendResult[]>;
  /** Tickets with no receipt yet are absent from the result. */
  getReceipts(appId: NotificationApp, ticketIds: string[]): Promise<Map<string, PushReceipt>>;
}
