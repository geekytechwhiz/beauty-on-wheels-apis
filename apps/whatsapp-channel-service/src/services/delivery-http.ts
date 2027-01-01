import { createChildLogger, createLogger } from '@api-hub/observability';
import { ApiResponse } from '@api-hub/utils';
import { ChannelError, CHANNEL_ERROR_CODE, isChannelError } from '../errors/channel-error';
import { OutboundDeliveryRecord } from '../types/domain';
import { HttpRequest, HttpResponse } from './webhook-http';
import { assertCallerAuthorized, fromApi, normalizeError, toErrorResponse } from './message-http';
import { WhatsAppMessageService } from './whatsapp-message.service';

const logger = createChildLogger(createLogger({ service: 'whatsapp-channel-service', redactPII: true }), {
  component: 'whatsapp-delivery-http',
});

export function isDeliveryStatusRequest(request: Pick<HttpRequest, 'method' | 'path'>): boolean {
  return request.method === 'GET' && /\/whatsapp\/messages\/[^/]+$/.test(request.path);
}

export async function handleDeliveryStatusRequest(
  request: HttpRequest,
  serviceFactory: () => Promise<Pick<WhatsAppMessageService, 'getDelivery'>>,
): Promise<HttpResponse> {
  const correlationId = header(request.headers, 'x-correlation-id') || `corr-${Date.now()}`;
  logger.info({
    event: 'whatsapp_delivery_status_requested',
    correlationId,
    method: request.method,
    path: request.path,
  });

  try {
    assertCallerAuthorized(request.headers);
    const notificationId = notificationIdFromRequest(request);
    if (!notificationId) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'notificationId is required', {
        metadata: { field: 'notificationId' },
      });
    }
    const service = await serviceFactory();
    const delivery = await service.getDelivery(notificationId);
    return fromApi(ApiResponse.ok(
      toDeliveryStatusResponse(delivery),
      { title: 'OK', description: 'WhatsApp delivery status', severity: 'SUCCESS' },
      { correlationId },
    ));
  } catch (error) {
    const channel = isChannelError(error) ? error : normalizeError(error);
    logger.error({
      event: 'whatsapp_delivery_status_failed',
      correlationId,
      code: channel.code,
    });
    return fromApi(toErrorResponse(channel, correlationId));
  }
}

export function toDeliveryStatusResponse(delivery: OutboundDeliveryRecord) {
  return {
    notificationId: delivery.notificationId,
    messageId: delivery.whatsappMessageId,
    status: delivery.status,
    purpose: delivery.purpose,
    templateKey: delivery.templateKey,
    templateName: delivery.resolvedTemplateName ?? delivery.templateKey,
    requestedTemplateName: delivery.originalTemplateName ?? delivery.resolvedTemplateName ?? delivery.templateKey,
    notificationType: delivery.notificationType,
    correlationId: delivery.correlationId,
    idempotencyKey: delivery.idempotencyKey,
    recipientMasked: delivery.recipientMasked,
    timestamps: {
      createdAt: delivery.createdAt,
      updatedAt: delivery.updatedAt,
      sentAt: delivery.sentAt,
      deliveredAt: delivery.deliveredAt,
      readAt: delivery.readAt,
      failedAt: delivery.failedAt,
    },
    failure: delivery.status === 'failed' || delivery.metaErrorCode || delivery.failedAt
      ? {
          metaErrorCode: delivery.metaErrorCode,
          metaErrorTitle: delivery.metaErrorTitle,
          metaErrorMessage: delivery.metaErrorMessage,
          failedAt: delivery.failedAt,
        }
      : undefined,
  };
}

function notificationIdFromRequest(request: HttpRequest): string | undefined {
  const fromPath = request.pathParameters?.notificationId?.trim();
  if (fromPath) return decodeURIComponent(fromPath);
  const match = request.path.match(/\/whatsapp\/messages\/([^/]+)$/);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}
