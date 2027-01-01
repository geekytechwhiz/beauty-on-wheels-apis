import { createChildLogger, createLogger, withContext } from '@api-hub/observability';
import { maskPhone } from '../errors/channel-error';
import { ConversationFlow } from '../flows/conversation.flow';
import { ConversationStore } from '../repositories/conversation.repository';
import { recordMetric, WHATSAPP_METRIC } from '../infra/metrics';
import { MetaWhatsAppProvider } from '../providers/meta-whatsapp.provider';
import { DELIVERY_STATUS, DeliveryStatus } from '../types/domain';
import { CustomerChannelService } from './customer-channel.service';
import { AvailabilityInteractionService } from './availability-interaction.service';
import { WhatsAppWebhookPayload } from '../types/whatsapp';

const logger = createChildLogger(createLogger({ service: 'whatsapp-channel-service', redactPII: true }), {
  component: 'channel-service',
});

export class WhatsAppChannelService {
  constructor(
    private readonly store: ConversationStore,
    private readonly meta: MetaWhatsAppProvider,
    private readonly flow: ConversationFlow,
    private readonly customers: CustomerChannelService,
    private readonly availability: Pick<AvailabilityInteractionService, 'handle'> = new AvailabilityInteractionService(
      process.env.STAFF_AVAILABILITY_DECLARE_FUNCTION ?? '',
    ),
  ) {}

  async processWebhook(payload: WhatsAppWebhookPayload, correlationId: string): Promise<void> {
    await withContext({ correlationId }, async () => {
      for (const status of this.meta.parseStatuses(payload)) {
        const normalized = normalizeDeliveryStatus(status.status);
        logger.info({
          event: 'whatsapp_status',
          status: normalized ?? status.status,
          whatsappMessageId: status.messageId,
          correlationId,
        });
        if (!status.messageId || !normalized) continue;
        const claimed = await this.store.claimEvent(status.eventId, status.messageId);
        if (!claimed) {
          logger.info({ event: 'duplicate_status_webhook', whatsappMessageId: status.messageId, correlationId });
          continue;
        }
        try {
          const firstError = status.errors?.[0];
          const updated = await this.store.updateDeliveryStatus(status.messageId, normalized, {
            metaErrorCode: firstError?.code,
            metaErrorTitle: firstError?.title,
            metaErrorMessage: firstError?.message ?? firstError?.details,
            occurredAt: metaTimestampToIso(status.timestamp),
          });
          logger.info({
            event: 'whatsapp_status_persisted',
            status: updated?.status ?? normalized,
            whatsappMessageId: status.messageId,
            notificationId: updated?.notificationId,
            correlationId: updated?.correlationId ?? correlationId,
            metaErrorCode: updated?.metaErrorCode,
          });
          await this.store.completeEvent(status.eventId);
        } catch (error) {
          await this.store.releaseEvent(status.eventId);
          throw error;
        }
      }

      const messages = this.meta.parseMessages(payload);
      for (const message of messages) {
        recordMetric(WHATSAPP_METRIC.MESSAGES_RECEIVED);
        const claimed = await this.store.claimEvent(message.messageId, message.messageId);
        if (!claimed) {
          logger.info({ event: 'duplicate_webhook', whatsappMessageId: message.messageId, correlationId });
          continue;
        }
        try {
          await withContext({ correlationId, whatsappMessageId: message.messageId }, async () => {
            await this.meta.markRead(message.messageId).catch((error: unknown) => {
              logger.warn({ event: 'mark_read_failed', whatsappMessageId: message.messageId, err: error });
            });
            const profileName = payload.entry?.[0]?.changes?.[0]?.value?.contacts?.find((contact) => contact.wa_id === message.from)?.profile?.name;
            const customerId = await this.customers.resolveCustomer(message.from, profileName);
            logger.info({
              event: 'message_received',
              correlationId,
              whatsappMessageId: message.messageId,
              customerId,
              phoneMasked: maskPhone(message.from),
              messageType: message.type,
            });
            const handledAvailability = await this.availability.handle(message, customerId);
            if (!handledAvailability) await this.flow.handle(message, customerId);
          });
          await this.store.completeEvent(message.messageId);
        } catch (error) {
          await this.store.releaseEvent(message.messageId);
          recordMetric(WHATSAPP_METRIC.WEBHOOK_FAILED);
          throw error;
        }
      }
    });
  }
}

function metaTimestampToIso(timestamp: string | undefined): string | undefined {
  if (!timestamp) return undefined;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return new Date(seconds * 1000).toISOString();
}

function normalizeDeliveryStatus(status: string | undefined): DeliveryStatus | undefined {
  switch (status) {
    case 'sent':
      return DELIVERY_STATUS.SENT;
    case 'delivered':
      return DELIVERY_STATUS.DELIVERED;
    case 'read':
      return DELIVERY_STATUS.READ;
    case 'failed':
      return DELIVERY_STATUS.FAILED;
    default:
      return undefined;
  }
}
