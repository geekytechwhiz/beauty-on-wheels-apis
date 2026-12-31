import { createLogger } from '@api-hub/observability';

import { flags } from '../configs/env.config';
import { CUSTOMER_QUIET_HOURS, isQuiet, safeTimeZone } from '../domain/quiet-hours';
import { UserContactClient, UserPreferencesClient } from '../integrations/internal-http.client';
import type { NotificationPlan, NotificationRule } from '../domain/rules';
import type { InboxScope } from '../domain/keys';
import { WhatsAppChannelClient } from './channel.client';
import { buildCanonicalContext } from './context';
import {
  buildIntegrationTestChannelRequest,
  integrationTestRecipient,
  isWhatsAppIntegrationTestMode,
  maskRecipient,
  integrationTestTemplateName,
  originalTemplateName,
} from './integration-test';
import { whatsappTypeForRule } from './rule-map';

const logger = createLogger({ service: 'notification-whatsapp-dispatch', redactPII: true });

export interface WhatsAppDispatchInput {
  rule: NotificationRule;
  plan: NotificationPlan;
  scope: InboxScope;
  businessKey: string;
  timestamp: string;
  payload?: unknown;
  correlationId?: string;
  eventName?: string;
}

/** Independent WhatsApp delivery. Failures never block inbox or push. */
export class WhatsAppDispatchService {
  constructor(
    private readonly preferences: Pick<UserPreferencesClient, 'get'> = new UserPreferencesClient(),
    private readonly contacts: Pick<UserContactClient, 'get'> = new UserContactClient(),
    private readonly channel: Pick<WhatsAppChannelClient, 'send'> = new WhatsAppChannelClient(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async dispatch(input: WhatsAppDispatchInput): Promise<'sent' | 'skipped' | 'failed'> {
    const testMode = isWhatsAppIntegrationTestMode();
    const notificationType = whatsappTypeForRule(input.rule.ruleCode) ?? (testMode ? input.rule.ruleCode : undefined);
    if (!notificationType) return 'skipped';
    if (!flags.whatsappEnabled) {
      logger.info({ event: 'whatsapp_skipped', reason: 'disabled', ruleCode: input.rule.ruleCode, notificationType });
      return 'skipped';
    }
    if (!flags.isInWhatsAppAudience(input.scope.userId)) {
      logger.info({ event: 'whatsapp_skipped', reason: 'outsideAudience', ruleCode: input.rule.ruleCode });
      return 'skipped';
    }

    const testRecipient = testMode ? integrationTestRecipient() : undefined;
    if (testMode && !testRecipient) {
      logger.warn({
        event: 'whatsapp_skipped',
        reason: 'missingTestRecipient',
        ruleCode: input.rule.ruleCode,
        notificationType,
        integrationTestMode: true,
      });
      return 'skipped';
    }

    try {
      const preferences = await this.preferences.get(input.scope.userId);
      // Default GET values are not consent. WhatsApp stays off until the user saves preferences.
      if (preferences.whatsapp !== true || !preferences.updatedAt) {
        logger.info({ event: 'whatsapp_skipped', reason: 'preferenceOff', userId: input.scope.userId });
        return 'skipped';
      }
      if (input.rule.respectsQuietHours && isQuiet(this.clock(), safeTimeZone(preferences.timezone), CUSTOMER_QUIET_HOURS)) {
        logger.info({ event: 'whatsapp_skipped', reason: 'quietHours', userId: input.scope.userId });
        return 'skipped';
      }
      const contact = await this.contacts.get(input.scope.userId);
      if (contact.status && contact.status !== 'active') {
        logger.info({ event: 'whatsapp_skipped', reason: 'inactiveRecipient', userId: input.scope.userId });
        return 'skipped';
      }
      if (!testMode && !contact.phone?.trim()) {
        logger.info({ event: 'whatsapp_skipped', reason: 'noPhone', userId: input.scope.userId });
        return 'skipped';
      }
      const recipientName = [contact.firstName, contact.lastName].filter(Boolean).join(' ').trim() || contact.firstName;
      const context = buildCanonicalContext({
        plan: input.plan,
        recipientName,
        eventTimestamp: input.timestamp,
        payload: input.payload,
      });
      const to = testMode ? testRecipient! : contact.phone!;
      const businessEntityId = String(input.plan.target.resourceId ?? input.plan.facts[0] ?? '');
      const result = await this.sendWithRetry({
        to,
        notificationType,
        context,
        locale: localeOf(preferences.language),
        correlationId: input.correlationId,
        idempotencyKey: `whatsapp:${input.businessKey}`,
        ...(testMode
          ? {
              integrationTestBody: buildIntegrationTestChannelRequest({
                to,
                notificationType,
                ruleCode: input.rule.ruleCode,
                idempotencyKey: `whatsapp:${input.businessKey}`,
                correlationId: input.correlationId,
                businessEntityId,
              }),
            }
          : {}),
      });
      logger.info({
        event: 'whatsapp_dispatch_result',
        eventName: input.eventName,
        ruleCode: input.rule.ruleCode,
        notificationType,
        originalTemplateName: originalTemplateName(notificationType),
        resolvedTemplateName: testMode ? integrationTestTemplateName() : originalTemplateName(notificationType),
        integrationTestMode: testMode,
        businessEntityId,
        recipient: maskRecipient(to),
        correlationId: input.correlationId,
        messageId: result.messageId,
        status: result.status,
        idempotentReplay: result.idempotentReplay === true,
      });
      return 'sent';
    } catch (error) {
      logger.warn({
        event: 'whatsapp_dispatch_failed',
        eventName: input.eventName,
        ruleCode: input.rule.ruleCode,
        notificationType,
        integrationTestMode: testMode,
        correlationId: input.correlationId,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return 'failed';
    }
  }

  private async sendWithRetry(request: Parameters<WhatsAppChannelClient['send']>[0]): Promise<Awaited<ReturnType<WhatsAppChannelClient['send']>>> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await this.channel.send(request);
      } catch (error) {
        lastError = error;
        const retryable = Boolean(error && typeof error === 'object' && 'retryable' in error && (error as { retryable?: boolean }).retryable);
        if (!retryable || attempt === 3) throw error;
        const delay = 200 * 2 ** (attempt - 1) + Math.floor(Math.random() * 50);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    throw lastError;
  }
}

function localeOf(language: string | undefined): string | undefined {
  if (!language?.trim()) return undefined;
  const normalized = language.trim().replace('-', '_');
  if (normalized === 'en' || normalized.toLowerCase().startsWith('en_')) return 'en_US';
  return undefined;
}

let service: WhatsAppDispatchService | undefined;

export function getWhatsAppDispatchService(): WhatsAppDispatchService {
  service ??= new WhatsAppDispatchService();
  return service;
}
