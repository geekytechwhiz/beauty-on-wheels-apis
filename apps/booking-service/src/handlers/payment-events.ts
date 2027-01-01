import { createLogger } from '@api-hub/observability';
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { z } from 'zod';

import { getRazorpayWebhookService } from '../services/razorpay-webhook.service';

const logger = createLogger({ service: 'payment-events-worker', redactPII: true });

/** Published by the Payment Service (src/lib/events.ts there) after it verified the webhook signature. */
const PaymentEventSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.enum(['ProviderPaymentCaptured', 'ProviderPaymentFailed']),
  data: z.object({
    provider: z.literal('RAZORPAY'),
    providerEventType: z.enum(['payment.captured', 'order.paid', 'payment.failed']),
    providerOrderId: z.string().min(1),
    providerPaymentId: z.string().min(1).optional(),
    amount: z.number().optional(),
    currency: z.string().optional(),
    notes: z.object({
      planId: z.string().optional(),
      bookingId: z.string().optional(),
      paymentId: z.string().optional(),
    }),
  }),
});

/**
 * Applies payment events to plan and booking checkouts, on the same path as the
 * webhook. A message that keeps failing ends in the dead-letter queue, never dropped.
 */
export const applyPaymentEvents = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const applied = await Promise.all(event.Records.map(handleRecord));
  const failed = event.Records.filter((_record, index) => !applied[index]);
  return { batchItemFailures: failed.map((record) => ({ itemIdentifier: record.messageId })) };
};

async function handleRecord(record: SQSRecord): Promise<boolean> {
  try {
    await apply(PaymentEventSchema.parse(JSON.parse(record.body)));
    return true;
  } catch (error) {
    logger.error({
      event: 'payment_event_failed',
      messageId: record.messageId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function apply({ eventId, data }: z.infer<typeof PaymentEventSchema>): Promise<void> {
  const facts = { amount: data.amount, currency: data.currency, notes: data.notes };
  // Razorpay's own event shape, so both entry points share one implementation.
  const payload = data.providerPaymentId
    ? { payment: { entity: { id: data.providerPaymentId, order_id: data.providerOrderId, ...facts } } }
    : { order: { entity: { id: data.providerOrderId, ...facts } } };
  await getRazorpayWebhookService().process({ event: data.providerEventType, payload }, eventId);
}
