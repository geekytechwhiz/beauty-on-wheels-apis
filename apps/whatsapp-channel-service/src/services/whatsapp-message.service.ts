import { randomUUID } from 'node:crypto';
import { createChildLogger, createLogger } from '@api-hub/observability';
import { ChannelConfig } from '../config/env';
import { ChannelError, CHANNEL_ERROR_CODE, isChannelError, maskPhone } from '../errors/channel-error';
import { MetaWhatsAppProvider } from '../providers/meta-whatsapp.provider';
import { ConversationStore } from '../repositories/conversation.repository';
import {
  isMessagePurpose,
  isTemplateKey,
  MESSAGE_PURPOSE,
  redactTemplateVariables,
  TEMPLATE_REGISTRY,
  TemplateKey,
} from '../templates/registry';
import { DELIVERY_STATUS, DeliveryStatus } from '../types/domain';
import { OutboundMessageService } from './outbound-message.service';

const logger = createChildLogger(createLogger({ service: 'whatsapp-channel-service', redactPII: true }), {
  component: 'whatsapp-message',
});

const E164 = /^\+?[1-9]\d{7,14}$/;
const MAX_TEXT_LENGTH = 4096;
const DELIVERY_TTL_SECONDS = 30 * 24 * 60 * 60;
const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;

export interface SendNotificationCommand {
  to?: unknown;
  message?: unknown;
  purpose?: unknown;
  templateKey?: unknown;
  notificationType?: unknown;
  locale?: unknown;
  parameters?: unknown;
  context?: unknown;
  correlationId?: unknown;
  idempotencyKey?: unknown;
}

export interface SendNotificationResult {
  notificationId: string;
  messageId?: string;
  to: string;
  status: DeliveryStatus;
  purpose?: string;
  templateKey?: string;
  idempotentReplay?: boolean;
}

export function normalizeWhatsAppRecipient(value: string): string | null {
  const trimmed = value.trim();
  if (!E164.test(trimmed)) return null;
  return trimmed.replace(/^\+/, '');
}

export class WhatsAppMessageService {
  constructor(
    private readonly meta: Pick<MetaWhatsAppProvider, 'sendText'>,
    private readonly outbound: OutboundMessageService,
    private readonly store: Pick<
      ConversationStore,
      'getIdempotency' | 'putIdempotency' | 'putDelivery' | 'getDeliveryByNotificationId'
    >,
    private readonly config: Pick<ChannelConfig, 'mode' | 'testRecipients' | 'allowSessionText'>,
  ) {}

  async send(command: SendNotificationCommand): Promise<SendNotificationResult> {
    const to = this.recipient(command.to);
    this.assertRecipientAllowed(to);
    const correlationId = optionalString(command.correlationId);
    const idempotencyKey = optionalString(command.idempotencyKey);

    if (idempotencyKey) {
      const existing = await this.store.getIdempotency(idempotencyKey);
      if (existing) {
        const delivery = await this.store.getDeliveryByNotificationId(existing.notificationId);
        return {
          notificationId: existing.notificationId,
          messageId: existing.whatsappMessageId ?? delivery?.whatsappMessageId,
          to,
          status: existing.status,
          purpose: delivery?.purpose,
          templateKey: delivery?.templateKey,
          idempotentReplay: true,
        };
      }
    }

    const templateKey = optionalString(command.templateKey) ?? optionalString(command.notificationType);
    if (templateKey) {
      return this.sendTemplate(to, templateKey, command, correlationId, idempotencyKey);
    }

    const hasMessage = typeof command.message === 'string' && command.message.trim() !== '';
    if (!this.config.allowSessionText || this.config.mode === 'production') {
      throw new ChannelError(
        CHANNEL_ERROR_CODE.VALIDATION_ERROR,
        'templateKey is required; free-form session text is disabled in this environment',
        { metadata: { field: 'templateKey' } },
      );
    }
    if (!hasMessage) {
      throw new ChannelError(
        CHANNEL_ERROR_CODE.VALIDATION_ERROR,
        'Provide templateKey (or a Meta template payload) or message text',
        { metadata: { field: 'templateKey' } },
      );
    }

    return this.sendSessionText(to, command.message, correlationId, idempotencyKey);
  }

  /** @deprecated Prefer send() with a registered templateKey. */
  async sendText(command: { to?: unknown; message?: unknown }): Promise<{ messageId: string; to: string }> {
    const result = await this.send(command);
    if (!result.messageId) {
      throw new ChannelError(CHANNEL_ERROR_CODE.WHATSAPP_SEND_FAILED, 'WhatsApp message was not submitted');
    }
    return { messageId: result.messageId, to: result.to };
  }

  private async sendTemplate(
    to: string,
    templateKey: string,
    command: SendNotificationCommand,
    correlationId: string | undefined,
    idempotencyKey: string | undefined,
  ): Promise<SendNotificationResult> {
    if (!isTemplateKey(templateKey)) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `Unknown template key: ${templateKey}`, {
        metadata: { field: 'templateKey' },
      });
    }
    const purpose = optionalString(command.purpose);
    if (purpose && !isMessagePurpose(purpose)) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Unsupported message purpose', {
        metadata: { field: 'purpose' },
      });
    }
    const definition = TEMPLATE_REGISTRY[templateKey as TemplateKey];
    if (Array.isArray(command.parameters) && command.parameters.length !== definition.requiredVariables.length) {
      throw new ChannelError(
        CHANNEL_ERROR_CODE.VALIDATION_ERROR,
        `Template ${templateKey} requires ${definition.requiredVariables.length} parameters`,
        { metadata: { field: 'parameters', templateKey } },
      );
    }
    const parameters = bindParameters(definition.requiredVariables, {
      ...readParameters(command.context),
      ...readParameters(command.parameters),
    });
    logger.info({
      event: 'whatsapp_send_attempted',
      to: maskPhone(to),
      purpose: purpose ?? definition.purpose,
      templateKey,
      parameters: redactTemplateVariables(definition, parameters),
    });

    const notificationId = randomUUID();
    const now = new Date().toISOString();
    const expiresAt = Math.floor(Date.now() / 1000) + DELIVERY_TTL_SECONDS;

    try {
      const result = await this.outbound.sendTemplate(to, templateKey as TemplateKey, parameters, {
        purpose,
        locale: optionalString(command.locale),
      });
      await this.persistSubmission({
        notificationId,
        messageId: result.messageId,
        to,
        status: DELIVERY_STATUS.SUBMITTED,
        purpose: purpose ?? definition.purpose,
        templateKey,
        notificationType: definition.notificationType ?? templateKey,
        correlationId,
        idempotencyKey,
        now,
        expiresAt,
      });
      return {
        notificationId,
        messageId: result.messageId,
        to,
        status: DELIVERY_STATUS.SUBMITTED,
        purpose: purpose ?? definition.purpose,
        templateKey,
      };
    } catch (error) {
      logger.error({
        event: 'whatsapp_send_failed',
        to: maskPhone(to),
        templateKey,
        code: isChannelError(error) ? error.code : CHANNEL_ERROR_CODE.INTERNAL_ERROR,
      });
      throw error;
    }
  }

  private async sendSessionText(
    to: string,
    messageValue: unknown,
    correlationId: string | undefined,
    idempotencyKey: string | undefined,
  ): Promise<SendNotificationResult> {
    const message = this.body(messageValue);
    logger.info({ event: 'whatsapp_send_attempted', to: maskPhone(to), purpose: 'sessionText' });
    const notificationId = randomUUID();
    const now = new Date().toISOString();
    const expiresAt = Math.floor(Date.now() / 1000) + DELIVERY_TTL_SECONDS;
    try {
      const result = await this.meta.sendText(to, message);
      await this.persistSubmission({
        notificationId,
        messageId: result.messageId,
        to,
        status: DELIVERY_STATUS.SUBMITTED,
        purpose: MESSAGE_PURPOSE.UTILITY,
        correlationId,
        idempotencyKey,
        now,
        expiresAt,
      });
      return {
        notificationId,
        messageId: result.messageId,
        to,
        status: DELIVERY_STATUS.SUBMITTED,
        purpose: MESSAGE_PURPOSE.UTILITY,
      };
    } catch (error) {
      logger.error({
        event: 'whatsapp_send_failed',
        to: maskPhone(to),
        code: isChannelError(error) ? error.code : CHANNEL_ERROR_CODE.INTERNAL_ERROR,
      });
      throw error;
    }
  }

  private async persistSubmission(input: {
    notificationId: string;
    messageId: string;
    to: string;
    status: DeliveryStatus;
    purpose?: string;
    templateKey?: string;
    notificationType?: string;
    correlationId?: string;
    idempotencyKey?: string;
    now: string;
    expiresAt: number;
  }): Promise<void> {
    try {
      await this.store.putDelivery({
        notificationId: input.notificationId,
        whatsappMessageId: input.messageId,
        status: input.status,
        purpose: input.purpose,
        templateKey: input.templateKey,
        notificationType: input.notificationType,
        recipientMasked: maskPhone(input.to),
        attemptCount: 1,
        sentAt: input.now,
        correlationId: input.correlationId,
        idempotencyKey: input.idempotencyKey,
        createdAt: input.now,
        updatedAt: input.now,
        expiresAt: input.expiresAt,
      });
      if (input.idempotencyKey) {
        await this.store.putIdempotency({
          idempotencyKey: input.idempotencyKey,
          notificationId: input.notificationId,
          whatsappMessageId: input.messageId,
          status: input.status,
          createdAt: input.now,
          expiresAt: Math.floor(Date.now() / 1000) + IDEMPOTENCY_TTL_SECONDS,
        });
      }
    } catch (error) {
      logger.warn({
        event: 'whatsapp_delivery_persist_failed',
        notificationId: input.notificationId,
        errorName: error instanceof Error ? error.name : 'Error',
      });
    }
  }

  private assertRecipientAllowed(to: string): void {
    if (this.config.mode !== 'development') return;
    if (this.config.testRecipients.length === 0) return;
    if (!this.config.testRecipients.includes(to)) {
      throw new ChannelError(
        CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR,
        'Recipient is not on the development test allowlist',
        { metadata: { field: 'to' } },
      );
    }
  }

  private recipient(value: unknown): string {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Recipient phone number is required', {
        metadata: { field: 'to' },
      });
    }
    const to = normalizeWhatsAppRecipient(value);
    if (!to) {
      throw new ChannelError(
        CHANNEL_ERROR_CODE.VALIDATION_ERROR,
        'Recipient must be a WhatsApp phone number in E.164 format',
        { metadata: { field: 'to' } },
      );
    }
    return to;
  }

  private body(value: unknown): string {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Message text is required', {
        metadata: { field: 'message' },
      });
    }
    const message = value.trim();
    if (message.length > MAX_TEXT_LENGTH) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Message text must be 4096 characters or fewer', {
        metadata: { field: 'message' },
      });
    }
    return message;
  }
}

function bindParameters(required: string[], values: Record<string, string>): Record<string, string> {
  const positional = required.every((_, index) => values[String(index)] !== undefined) && required.length > 0
    && Object.keys(values).every((key) => /^\d+$/.test(key));
  if (!positional) return values;
  const bound: Record<string, string> = { ...values };
  required.forEach((name, index) => {
    bound[name] = values[String(index)];
  });
  return bound;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function readParameters(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (Array.isArray(value)) {
    const parameters: Record<string, string> = {};
    value.forEach((entry, index) => {
      if (typeof entry !== 'string') {
        throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `parameters[${index}] must be a string`, {
          metadata: { field: 'parameters' },
        });
      }
      parameters[String(index)] = entry;
    });
    return parameters;
  }
  if (!value || typeof value !== 'object') {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'parameters must be an object', {
      metadata: { field: 'parameters' },
    });
  }
  const parameters: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'number' && Number.isFinite(entry)) {
      parameters[key] = String(entry);
      continue;
    }
    if (typeof entry !== 'string') {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, `parameters.${key} must be a string`, {
        metadata: { field: `parameters.${key}` },
      });
    }
    parameters[key] = entry;
  }
  return parameters;
}
