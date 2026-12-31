import { createLogger } from '@api-hub/observability';
import { z } from 'zod';

import { env } from '../configs/env.config';
import type { NotificationApp } from '../domain/constants';
import {
  RECEIPT_OUTCOME,
  SEND_OUTCOME,
  type PushMessage,
  type PushProvider,
  type PushReceipt,
  type SendResult,
} from './push-provider';

const logger = createLogger({ service: 'notification-expo-push-provider', redactPII: true });

const BASE_URL = 'https://exp.host/--/api/v2/push';
const MAX_MESSAGES = 100;
const MAX_RECEIPTS = 1000;
const TIMEOUT_MS = 10_000;

const ErrorDetail = z.object({ error: z.string().optional() }).optional();
const TicketsSchema = z.object({
  data: z.array(
    z.union([
      z.object({ status: z.literal('ok'), id: z.string().min(1) }),
      z.object({ status: z.literal('error'), details: ErrorDetail }),
    ]),
  ),
});
const ReceiptsSchema = z.object({
  data: z.record(z.string(), z.object({ status: z.enum(['ok', 'error']), details: ErrorDetail })),
});
const FailureSchema = z.object({ errors: z.array(z.object({ code: z.string().optional() })).min(1) });

type Failure = Exclude<SendResult, { outcome: 'accepted' }>;
type Answer = { ok: true; body: unknown } | { ok: false; failure: Failure };

/**
 * Expo Push API. The `message` of an Expo error can quote the push token, so only error codes
 * are read, returned and logged.
 */
export class ExpoPushProvider implements PushProvider {
  constructor(private readonly fetcher: typeof fetch = (...args) => fetch(...args)) {}

  async sendBatch(appId: NotificationApp, messages: PushMessage[]): Promise<SendResult[]> {
    const results: SendResult[] = [];
    for (let index = 0; index < messages.length; index += MAX_MESSAGES) {
      results.push(...(await this.sendChunk(appId, messages.slice(index, index + MAX_MESSAGES))));
    }
    return results;
  }

  async getReceipts(appId: NotificationApp, ticketIds: string[]): Promise<Map<string, PushReceipt>> {
    const receipts = new Map<string, PushReceipt>();
    for (let index = 0; index < ticketIds.length; index += MAX_RECEIPTS) {
      const answer = await this.post(appId, 'getReceipts', { ids: ticketIds.slice(index, index + MAX_RECEIPTS) });
      // Unanswered tickets are absent, so they are asked for again later.
      if (!answer.ok) continue;
      const parsed = ReceiptsSchema.safeParse(answer.body);
      if (!parsed.success) {
        logger.error({ event: 'expo_receipts_invalid' });
        continue;
      }
      for (const [ticketId, receipt] of Object.entries(parsed.data.data)) {
        const errorCode = receipt.details?.error;
        if (receipt.status === 'ok') receipts.set(ticketId, { outcome: RECEIPT_OUTCOME.HANDED_OFF });
        else {
          const invalid = errorCode === 'DeviceNotRegistered';
          receipts.set(ticketId, { outcome: invalid ? RECEIPT_OUTCOME.INVALID_DEVICE : RECEIPT_OUTCOME.FAILED, errorCode });
        }
      }
    }
    return receipts;
  }

  private async sendChunk(appId: NotificationApp, messages: PushMessage[]): Promise<SendResult[]> {
    const answer = await this.post(
      appId,
      'send',
      messages.map(({ pushToken, title, body, ttlSeconds, priority, data }) => ({
        to: pushToken, title, body, ttl: ttlSeconds, priority, data, sound: 'default',
      })),
    );
    if (!answer.ok) return messages.map(() => answer.failure);
    const parsed = TicketsSchema.safeParse(answer.body);
    // Expo answered 200, so the messages may be on their way. Sending again could repeat them.
    if (!parsed.success || parsed.data.data.length !== messages.length) {
      return messages.map(() => ({ outcome: SEND_OUTCOME.AMBIGUOUS, errorCode: 'invalidResponse' }));
    }
    return parsed.data.data.map((ticket) =>
      ticket.status === 'ok' ? { outcome: SEND_OUTCOME.ACCEPTED, ticketId: ticket.id } : ticketFailure(ticket.details?.error),
    );
  }

  private async post(appId: NotificationApp, path: 'send' | 'getReceipts', payload: unknown): Promise<Answer> {
    const token = env.expoAccessToken(appId);
    let response: Response;
    try {
      response = await this.fetcher(`${BASE_URL}/${path}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      return failed(path, { outcome: SEND_OUTCOME.AMBIGUOUS, errorCode: error instanceof Error ? error.name : 'unknown' });
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (response.ok) return { ok: true, body };

    const code = FailureSchema.safeParse(body).data?.errors[0].code ?? `http${response.status}`;
    if (response.status === 429 || response.status >= 500 || code === 'TOO_MANY_REQUESTS') {
      return failed(path, { outcome: SEND_OUTCOME.RETRYABLE, errorCode: code });
    }
    const configuration = response.status === 401 || response.status === 403 || code === 'UNAUTHORIZED' || code === 'PUSH_TOO_MANY_EXPERIENCE_IDS';
    return failed(path, { outcome: configuration ? SEND_OUTCOME.MISCONFIGURED : SEND_OUTCOME.PERMANENT, errorCode: code });
  }
}

function failed(path: string, failure: Failure): Answer {
  logger.warn({ event: 'expo_push_request_failed', path, ...failure });
  return { ok: false, failure };
}

function ticketFailure(code = 'unknown'): SendResult {
  if (code === 'DeviceNotRegistered') return { outcome: SEND_OUTCOME.INVALID_DEVICE, errorCode: code };
  if (code === 'MessageRateExceeded') return { outcome: SEND_OUTCOME.RETRYABLE, errorCode: code };
  if (code === 'InvalidCredentials' || code === 'MismatchSenderId') return { outcome: SEND_OUTCOME.MISCONFIGURED, errorCode: code };
  return { outcome: SEND_OUTCOME.PERMANENT, errorCode: code };
}
