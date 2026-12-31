import { createLogger } from '@api-hub/observability';

import { env } from '../configs/env.config';
import { DependencyUnavailableError, type FetchLike } from '../integrations/internal-http.client';

const logger = createLogger({ service: 'notification-whatsapp-client', redactPII: true });
const TIMEOUT_MS = 8_000;
const globalFetch: FetchLike = (url, init) => fetch(url, init);

export interface WhatsAppSendRequest {
  to: string;
  notificationType: string;
  context: Record<string, string>;
  locale?: string;
  correlationId?: string;
  idempotencyKey: string;
  /** When set, the channel receives this body instead of the registry notification payload. */
  integrationTestBody?: Record<string, unknown>;
}

export interface WhatsAppSendResult {
  notificationId?: string;
  messageId?: string;
  status?: string;
  idempotentReplay?: boolean;
}

export class WhatsAppChannelClient {
  constructor(private readonly fetcher: FetchLike = globalFetch) {}

  async send(request: WhatsAppSendRequest): Promise<WhatsAppSendResult> {
    if (!env.WHATSAPP_BASE_URL.trim() || !env.INTERNAL_SERVICE_TOKEN.trim()) {
      throw new DependencyUnavailableError('WhatsApp channel');
    }
    let response: Response;
    try {
      response = await this.fetcher(`${env.WHATSAPP_BASE_URL.replace(/\/+$/, '')}/whatsapp/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.INTERNAL_SERVICE_TOKEN}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': request.idempotencyKey,
          ...(request.correlationId ? { 'X-Correlation-Id': request.correlationId } : {}),
        },
        body: JSON.stringify(request.integrationTestBody ?? {
          to: request.to,
          notificationType: request.notificationType,
          purpose: 'utility',
          context: request.context,
          ...(request.locale ? { locale: request.locale } : {}),
          correlationId: request.correlationId,
          idempotencyKey: request.idempotencyKey,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      logger.warn({ event: 'whatsapp_channel_failed', reason: error instanceof Error ? error.name : 'unknown' });
      throw new DependencyUnavailableError('WhatsApp channel');
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      logger.warn({ event: 'whatsapp_channel_rejected', status: response.status, retryable });
      const error = new DependencyUnavailableError('WhatsApp channel');
      (error as { retryable?: boolean }).retryable = retryable;
      throw error;
    }
    const data = (payload as { data?: WhatsAppSendResult }).data ?? {};
    return data;
  }
}
