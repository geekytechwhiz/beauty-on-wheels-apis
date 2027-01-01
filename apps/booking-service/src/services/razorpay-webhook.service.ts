import { createHash } from 'crypto';

import { createChildLogger, createLogger } from '@api-hub/observability';

import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';
import { getRazorpayGateway, type RazorpayGateway } from '../integrations/razorpay.client';
import { getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import { getPlanCheckoutRepository, type PlanCheckoutRepository } from '../repositories/plan-checkout.repository';
import { PAYMENT_CAPTURE_SOURCE } from '../types/plan-checkout.types';
import { CHECKOUT_METRIC, recordCheckoutMetric } from './checkout-metrics';
import { getCustomerPlanPaymentsService, type CustomerPlanPaymentsService } from './customer-plan-payments.service';
import { getPaymentsService } from './payments.service';
import { getPlanCheckoutV2Service, type PlanCheckoutV2Service } from './plan-checkout-v2.service';

const baseLogger = createLogger({ service: 'razorpay-webhook-service', redactPII: true });

export interface RawWebhookRequest {
  body: string | null;
  isBase64Encoded?: boolean;
  headers: Record<string, string | undefined> | null;
}

type Entity = Record<string, unknown>;

/**
 * Applies Razorpay events. The Payment Service owns the public webhook and
 * publishes verified events, which arrive through `process`. `handle` is this
 * service's older endpoint, kept until Razorpay points at the Payment Service:
 * it checks the HMAC over the exact bytes received. V2 plan checkouts go to the capture processor and
 * every other event keeps the existing booking-payment behaviour.
 */
export class RazorpayWebhookService {
  private readonly logger = createChildLogger(baseLogger, { service: 'RazorpayWebhookService' });

  constructor(
    private readonly razorpay: () => RazorpayGateway = getRazorpayGateway,
    private readonly checkout: PlanCheckoutRepository = getPlanCheckoutRepository(),
    private readonly v2: () => PlanCheckoutV2Service = () => getPlanCheckoutV2Service(getCustomerPlansRepository()),
    private readonly bookingPayments: { processVerifiedRazorpayWebhook(payload: Record<string, unknown>): Promise<unknown> } = getPaymentsService(),
    private readonly planPayments: () => Pick<CustomerPlanPaymentsService, 'recordProviderCapture' | 'recordProviderFailure'> = getCustomerPlanPaymentsService,
  ) {}

  async handle(request: RawWebhookRequest): Promise<{ received: true; duplicate?: true }> {
    const raw = request.body == null
      ? ''
      : request.isBase64Encoded ? Buffer.from(request.body, 'base64').toString('utf8') : request.body;
    const signature = header(request.headers, 'x-razorpay-signature');
    if (!raw || !signature || !this.razorpay().verifyWebhookSignature(raw, signature)) {
      recordCheckoutMetric(CHECKOUT_METRIC.WEBHOOK_REJECTED);
      throw new BookingError('PAYMENT_SIGNATURE_INVALID', 'Razorpay webhook signature verification failed', 400);
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new BookingError('VALIDATION_ERROR', 'Webhook body is not JSON', 400);
    }
    const eventId = header(request.headers, 'x-razorpay-event-id') || createHash('sha256').update(raw).digest('hex');
    return this.process(payload, eventId);
  }

  /** The caller has already established that Razorpay sent this event. */
  async process(payload: Record<string, unknown>, eventId: string): Promise<{ received: true; duplicate?: true }> {
    recordCheckoutMetric(CHECKOUT_METRIC.WEBHOOK_RECEIVED);
    const eventType = typeof payload.event === 'string' ? payload.event : '';
    const payment = nested(payload, ['payload', 'payment', 'entity']);
    const order = nested(payload, ['payload', 'order', 'entity']);
    const orderId = str(payment?.order_id) || (eventType.startsWith('order.') ? str(order?.id) : '');
    const providerPaymentId = str(payment?.id);

    const attempt = orderId ? await this.findPlanAttempt(orderId, payment ?? order ?? {}) : null;
    if (!attempt) return this.bookingPayments.processVerifiedRazorpayWebhook(payload) as Promise<{ received: true }>;
    if (attempt.legacy) {
      // Repeats are harmless here, so no receipt is kept: every error stays retryable for the sender.
      if ((eventType === 'payment.captured' || eventType === 'order.paid') && providerPaymentId) {
        await this.planPayments().recordProviderCapture({ planId: attempt.planId, paymentId: attempt.paymentId, providerPaymentId });
      } else if (eventType === 'payment.failed') {
        // Not final for an order: the customer may retry inside checkout, so the payment stays open.
        await this.planPayments().recordProviderFailure({ planId: attempt.planId, paymentId: attempt.paymentId });
      }
      return { received: true };
    }

    const fresh = await this.checkout.recordWebhookReceipt({
      provider: 'RAZORPAY',
      eventId,
      eventType,
      ...(providerPaymentId ? { providerPaymentId } : {}),
      ...(orderId ? { providerOrderId: orderId } : {}),
      receivedAt: new Date().toISOString(),
    });
    if (!fresh) {
      recordCheckoutMetric(CHECKOUT_METRIC.WEBHOOK_DUPLICATE);
      return { received: true, duplicate: true };
    }
    try {
      if ((eventType === 'payment.captured' || eventType === 'order.paid') && providerPaymentId) {
        await this.v2().recordCapture({
          planId: attempt.planId,
          paymentId: attempt.paymentId,
          providerPaymentId,
          source: PAYMENT_CAPTURE_SOURCE.WEBHOOK,
        });
      } else {
        // payment.failed is not final for an order: the customer may retry inside checkout.
        this.logger.info({ event: 'razorpay_webhook_plan_event_noted', eventType, planId: attempt.planId, paymentId: attempt.paymentId });
      }
    } catch (error) {
      if (error instanceof BookingError && error.statusCode < 500) {
        // Definitive rejection (mismatched order/amount, already recorded): acknowledge, do not retry.
        this.logger.warn({ event: 'razorpay_webhook_plan_event_rejected', code: error.code, planId: attempt.planId, paymentId: attempt.paymentId });
        return { received: true };
      }
      // Let Razorpay redeliver: the receipt must not mask an unprocessed event.
      await this.checkout.deleteWebhookReceipt('RAZORPAY', eventId).catch(() => undefined);
      throw error;
    }
    return { received: true };
  }

  private async findPlanAttempt(orderId: string, entity: Entity): Promise<{ planId: string; paymentId: string; legacy?: true } | null> {
    const pointer = await this.checkout.findAttemptByOrder('RAZORPAY', orderId);
    if (pointer) return pointer;
    // The order response may have been lost before the pointer was written; notes carry the attempt.
    const notes = (entity.notes && typeof entity.notes === 'object' ? entity.notes : {}) as Entity;
    const planId = str(notes.planId);
    const paymentId = str(notes.paymentId);
    if (!planId || !paymentId) return null;
    const attempt = await this.checkout.getAttempt(planId, paymentId);
    if (!attempt) return null;
    return { planId, paymentId, ...(attempt.capacityEngine === CAPACITY_ENGINE.V2 ? {} : { legacy: true as const }) };
  }
}

function header(headers: RawWebhookRequest['headers'], name: string): string {
  if (!headers) return '';
  const match = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return match?.[1]?.trim() ?? '';
}

function nested(value: Record<string, unknown>, path: string[]): Entity | null {
  let current: unknown = value;
  for (const key of path) {
    if (!current || typeof current !== 'object') return null;
    current = (current as Entity)[key];
  }
  return current && typeof current === 'object' ? current as Entity : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

let service: RazorpayWebhookService | undefined;

export function getRazorpayWebhookService(): RazorpayWebhookService {
  service ??= new RazorpayWebhookService();
  return service;
}
