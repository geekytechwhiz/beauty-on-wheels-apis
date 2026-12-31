import { randomUUID } from 'crypto';

import { createLogger } from '@api-hub/observability';

import type { NotificationApp } from '../domain/constants';
import {
  RECEIPT_OUTCOME,
  SEND_OUTCOME,
  type PushMessage,
  type PushProvider,
  type PushReceipt,
  type SendResult,
} from './push-provider';

const logger = createLogger({ service: 'notification-fake-push-provider', redactPII: true });

/** Accepts everything and sends nothing. Used unless PUSH_PROVIDER is `expo`. */
export class FakePushProvider implements PushProvider {
  async sendBatch(appId: NotificationApp, messages: PushMessage[]): Promise<SendResult[]> {
    logger.info({
      event: 'fake_push_send',
      appId,
      notificationIds: messages.map((message) => message.data.notificationId),
    });
    return messages.map(() => ({ outcome: SEND_OUTCOME.ACCEPTED, ticketId: `fake-${randomUUID()}` }));
  }

  async getReceipts(_appId: NotificationApp, ticketIds: string[]): Promise<Map<string, PushReceipt>> {
    return new Map(ticketIds.map((ticketId) => [ticketId, { outcome: RECEIPT_OUTCOME.HANDED_OFF }]));
  }
}
