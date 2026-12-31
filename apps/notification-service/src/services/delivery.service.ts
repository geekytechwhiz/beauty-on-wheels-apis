import { createLogger } from '@api-hub/observability';
import { z } from 'zod';

import { flags } from '../configs/env.config';
import {
  DELIVERY_STATUS,
  INSTALLATION_STATUS,
  NOTIFICATION_PRIORITY,
  SUPPRESSION_REASON,
} from '../domain/constants';
import { CUSTOMER_QUIET_HOURS, nextAllowedAt, safeTimeZone } from '../domain/quiet-hours';
import { UserPreferencesClient } from '../integrations/internal-http.client';
import { getPushProvider } from '../providers';
import { SEND_OUTCOME, type PushMessage, type PushProvider, type SendResult } from '../providers/push-provider';
import { CLAIM_STATE, getDispatchRepository, type DispatchRepository } from '../repositories/dispatch.repository';
import { getInstallationsRepository, type InstallationsRepository } from '../repositories/installations.repository';
import type { DeliveryRecord, InstallationRecord, OutboxRecord } from '../types/records';
import { getRecipientScopeService, type RecipientScopeService } from './recipient-scope.service';

const logger = createLogger({ service: 'notification-delivery-service', redactPII: true });

export const RECEIPT_DELAY_MS = 15 * 60 * 1000;
const MAX_SEND_ATTEMPTS = 6;
const RETRY_BASE_MS = 30_000;
const RETRY_CEILING_MS = 30 * 60 * 1000;

/** Another worker is sending. The message goes back to the queue instead of closing the push. */
export class DeliveryInFlightError extends Error {
  constructor(notificationId: string) {
    super(`Delivery of ${notificationId} is in progress`);
    this.name = 'DeliveryInFlightError';
  }
}

const DispatchMessageSchema = z.object({ notificationId: z.uuid() });

type DeliveryOutcome = NonNullable<OutboxRecord['outcome']> | 'missing' | 'alreadyCompleted' | 'rescheduled';

interface Target {
  installation: InstallationRecord;
  pushToken: string;
  record: DeliveryRecord;
}

export class DeliveryService {
  constructor(
    private readonly dispatch: DispatchRepository = getDispatchRepository(),
    private readonly installations: InstallationsRepository = getInstallationsRepository(),
    private readonly scopes: Pick<RecipientScopeService, 'resolve'> = getRecipientScopeService(),
    private readonly preferences: Pick<UserPreferencesClient, 'get'> = new UserPreferencesClient(),
    private readonly provider: PushProvider = getPushProvider(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Handles each queued message on its own and returns the ids that should be redelivered. */
  async deliverBatch(messages: ReadonlyArray<{ messageId: string; body: string }>): Promise<string[]> {
    const failed: string[] = [];
    for (const message of messages) {
      try {
        await this.deliver(DispatchMessageSchema.parse(JSON.parse(message.body)).notificationId);
      } catch (error) {
        logger.warn({
          event: 'push_dispatch_returned_to_queue',
          messageId: message.messageId,
          error: error instanceof Error ? error.name : 'unknown',
        });
        failed.push(message.messageId);
      }
    }
    return failed;
  }

  /** Safe to repeat. Throws only when the queue should redeliver the message. */
  async deliver(notificationId: string): Promise<DeliveryOutcome> {
    const outcome = await this.run(notificationId);
    logger.info({ event: 'push_dispatch_result', notificationId, outcome });
    return outcome;
  }

  private async run(notificationId: string): Promise<DeliveryOutcome> {
    const outbox = await this.dispatch.getOutbox(notificationId);
    if (!outbox) return 'missing';
    if (outbox.status === 'completed') return 'alreadyCompleted';

    const now = this.clock();
    const nowIso = now.toISOString();
    const close = async (outcome: NonNullable<OutboxRecord['outcome']>) => {
      await this.dispatch.complete(notificationId, outcome, nowIso);
      return outcome;
    };
    if (outbox.pushExpiresAt <= nowIso) return close(SUPPRESSION_REASON.EXPIRED);
    if (!flags.pushEnabled) return close(SUPPRESSION_REASON.PUSH_DISABLED);
    if (!flags.isInPushAudience(outbox.userId)) return close(SUPPRESSION_REASON.OUTSIDE_AUDIENCE);

    // Access and preferences are read from their owners now, not from when the event arrived.
    // If an owner cannot answer, this throws and the push waits.
    const scope = await this.scopes.resolve(outbox.userId, outbox.appId);
    if (scope?.scopeId !== outbox.scopeId) return close(SUPPRESSION_REASON.SCOPE_REVOKED);
    const preferences = await this.preferences.get(outbox.userId);
    if (!preferences.push) return close(SUPPRESSION_REASON.PREFERENCE_OFF);

    if (outbox.respectsQuietHours) {
      const allowedAt = nextAllowedAt(now, safeTimeZone(preferences.timezone), CUSTOMER_QUIET_HOURS);
      if (allowedAt > now) return this.postpone(outbox, allowedAt, nowIso);
    }

    const devices = await this.currentDevices(outbox);
    if (devices.length === 0) return close(SUPPRESSION_REASON.NO_ACTIVE_DEVICE);

    const { targets, inFlight } = await this.claim(notificationId, devices, nowIso);
    const retryAttempt = targets.length > 0 ? await this.sendToDevices(outbox, targets, now) : undefined;
    if (inFlight) throw new DeliveryInFlightError(notificationId);
    if (retryAttempt !== undefined) return this.postpone(outbox, new Date(now.getTime() + backoffMs(retryAttempt)), nowIso);
    return close('attempted');
  }

  private async postpone(outbox: OutboxRecord, dueAt: Date, now: string): Promise<DeliveryOutcome> {
    const dueAtIso = dueAt.toISOString();
    if (dueAtIso >= outbox.pushExpiresAt) {
      await this.dispatch.complete(outbox.notificationId, SUPPRESSION_REASON.EXPIRED, now);
      return SUPPRESSION_REASON.EXPIRED;
    }
    await this.dispatch.reschedule(outbox.notificationId, dueAtIso, now);
    return 'rescheduled';
  }

  /** The index can be stale, so each installation is re-read before its token is used. */
  private async currentDevices(outbox: OutboxRecord): Promise<InstallationRecord[]> {
    const listed = await this.installations.listActive(outbox);
    const current = await Promise.all(listed.map((item) => this.installations.find(item.appId, item.installationId)));
    return current.filter(
      (item): item is InstallationRecord =>
        item?.status === INSTALLATION_STATUS.ACTIVE &&
        item.userId === outbox.userId &&
        item.scopeId === outbox.scopeId &&
        Boolean(item.pushToken),
    );
  }

  private async claim(notificationId: string, devices: InstallationRecord[], now: string) {
    const targets: Target[] = [];
    let inFlight = false;
    for (const installation of devices) {
      const claim = await this.dispatch.claimDelivery(notificationId, installation, now);
      if (claim.state === CLAIM_STATE.CLAIMED && installation.pushToken) {
        targets.push({ installation, pushToken: installation.pushToken, record: claim.record });
      }
      if (claim.state === CLAIM_STATE.IN_FLIGHT) inFlight = true;
    }
    return { targets, inFlight };
  }

  /** Returns the attempt number to back off from when at least one device needs a retry. */
  private async sendToDevices(outbox: OutboxRecord, targets: Target[], now: Date): Promise<number | undefined> {
    const messages = targets.map(({ pushToken }) => toMessage(outbox, pushToken, now));
    let results: SendResult[];
    try {
      results = await this.provider.sendBatch(outbox.appId, messages);
    } catch (error) {
      logger.error({ event: 'push_send_unanswered', error: error instanceof Error ? error.name : 'unknown' });
      results = [];
    }

    let retryAttempt: number | undefined;
    for (const [index, target] of targets.entries()) {
      const result = results[index] ?? { outcome: SEND_OUTCOME.AMBIGUOUS, errorCode: 'noResponse' };
      if (await this.record(target, result, now)) {
        retryAttempt = Math.max(retryAttempt ?? 0, target.record.attemptCount);
      }
    }
    return retryAttempt;
  }

  private async record({ installation, record }: Target, result: SendResult, now: Date): Promise<boolean> {
    const nowIso = now.toISOString();
    if (result.outcome === SEND_OUTCOME.ACCEPTED) {
      const receiptDueAt = new Date(now.getTime() + RECEIPT_DELAY_MS).toISOString();
      await this.dispatch.acceptDelivery(record, result.ticketId, receiptDueAt, nowIso);
      return false;
    }
    const detail = { errorCode: result.errorCode };
    const log = { notificationId: record.notificationId, outcome: result.outcome, ...detail };
    if (result.outcome === SEND_OUTCOME.MISCONFIGURED) logger.error({ event: 'push_provider_misconfigured', ...log });
    else logger.warn({ event: 'push_send_failed', ...log });

    if (result.outcome === SEND_OUTCOME.RETRYABLE || result.outcome === SEND_OUTCOME.MISCONFIGURED) {
      const retry = record.attemptCount < MAX_SEND_ATTEMPTS;
      await this.dispatch.finishDelivery(record, retry ? DELIVERY_STATUS.PENDING : DELIVERY_STATUS.FAILED, nowIso, detail);
      return retry;
    }
    if (result.outcome === SEND_OUTCOME.AMBIGUOUS) {
      await this.dispatch.finishDelivery(record, DELIVERY_STATUS.AMBIGUOUS, nowIso, detail);
      return false;
    }
    await this.dispatch.finishDelivery(record, DELIVERY_STATUS.FAILED, nowIso, detail);
    if (result.outcome === SEND_OUTCOME.INVALID_DEVICE) {
      await this.installations.disableToken(installation.appId, installation.installationId, record.tokenGeneration);
    }
    return false;
  }
}

function toMessage(outbox: OutboxRecord, pushToken: string, now: Date): PushMessage {
  const urgent = outbox.priority === NOTIFICATION_PRIORITY.CRITICAL || outbox.priority === NOTIFICATION_PRIORITY.HIGH;
  return {
    pushToken,
    title: outbox.title,
    body: outbox.body,
    ttlSeconds: Math.max(1, Math.floor((Date.parse(outbox.pushExpiresAt) - now.getTime()) / 1000)),
    priority: urgent ? 'high' : 'default',
    data: { schemaVersion: 1, notificationId: outbox.notificationId, ...outbox.target },
  };
}

function backoffMs(attempt: number): number {
  const ceiling = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_CEILING_MS);
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
}
