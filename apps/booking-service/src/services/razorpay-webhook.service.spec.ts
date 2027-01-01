import { BookingError } from '../errors';
import type { PlanCheckoutRepository } from '../repositories/plan-checkout.repository';
import { FakeRazorpay, webhookSignature } from './plan-checkout-v2.test-helper';
import type { PlanCheckoutV2Service } from './plan-checkout-v2.service';
import { RazorpayWebhookService } from './razorpay-webhook.service';

function event(type: string, entity: Record<string, unknown>) {
  const payload = type === 'order.paid'
    ? { payment: { entity }, order: { entity: { id: entity.order_id, status: 'paid' } } }
    : { payment: { entity } };
  const raw = JSON.stringify({ event: type, payload });
  return { body: raw, headers: { 'X-Razorpay-Signature': webhookSignature(raw), 'X-Razorpay-Event-Id': `evt-${type}` } };
}

describe('RazorpayWebhookService', () => {
  let checkout: jest.Mocked<Pick<PlanCheckoutRepository, 'findAttemptByOrder' | 'getAttempt' | 'recordWebhookReceipt' | 'deleteWebhookReceipt'>>;
  let v2: { recordCapture: jest.Mock };
  let legacy: { processVerifiedRazorpayWebhook: jest.Mock };
  let planPayments: { recordProviderCapture: jest.Mock; recordProviderFailure: jest.Mock };
  let service: RazorpayWebhookService;

  beforeEach(() => {
    checkout = {
      findAttemptByOrder: jest.fn().mockResolvedValue(null),
      getAttempt: jest.fn().mockResolvedValue(null),
      recordWebhookReceipt: jest.fn().mockResolvedValue(true),
      deleteWebhookReceipt: jest.fn().mockResolvedValue(undefined),
    };
    v2 = { recordCapture: jest.fn().mockResolvedValue({}) };
    legacy = { processVerifiedRazorpayWebhook: jest.fn().mockResolvedValue({ received: true }) };
    planPayments = { recordProviderCapture: jest.fn().mockResolvedValue(undefined), recordProviderFailure: jest.fn().mockResolvedValue(undefined) };
    const razorpay = new FakeRazorpay();
    service = new RazorpayWebhookService(() => razorpay, checkout as unknown as PlanCheckoutRepository, () => v2 as unknown as PlanCheckoutV2Service, legacy, () => planPayments);
  });

  it('rejects a missing or forged signature before reading the body', async () => {
    const { body } = event('payment.captured', { id: 'pay_1', order_id: 'order_1' });
    await expect(service.handle({ body, headers: {} })).rejects.toMatchObject({ code: 'PAYMENT_SIGNATURE_INVALID', statusCode: 400 });
    await expect(service.handle({ body, headers: { 'x-razorpay-signature': webhookSignature(`${body} `) } })).rejects.toMatchObject({ statusCode: 400 });
    expect(checkout.findAttemptByOrder).not.toHaveBeenCalled();
    expect(legacy.processVerifiedRazorpayWebhook).not.toHaveBeenCalled();
  });

  it('keeps existing booking-payment behaviour for orders that are not V2 plan checkouts', async () => {
    await expect(service.handle(event('payment.captured', { id: 'pay_1', order_id: 'order_booking', notes: { bookingId: 'BK-1' } })))
      .resolves.toEqual({ received: true });
    expect(legacy.processVerifiedRazorpayWebhook).toHaveBeenCalledWith(expect.objectContaining({ event: 'payment.captured' }));
    expect(checkout.recordWebhookReceipt).not.toHaveBeenCalled();
    expect(v2.recordCapture).not.toHaveBeenCalled();
  });

  it('routes a V2 capture found through the order pointer', async () => {
    checkout.findAttemptByOrder.mockResolvedValue({ planId: 'PL-1', paymentId: 'PY-1' });
    await service.handle(event('payment.captured', { id: 'pay_1', order_id: 'order_1' }));
    expect(v2.recordCapture).toHaveBeenCalledWith({ planId: 'PL-1', paymentId: 'PY-1', providerPaymentId: 'pay_1', source: 'webhook' });
  });

  it('falls back to order notes only when they name an existing V2 attempt', async () => {
    checkout.getAttempt.mockResolvedValueOnce({ capacityEngine: 'v2' } as never);
    await service.handle(event('payment.captured', { id: 'pay_1', order_id: 'order_1', notes: { planId: 'PL-1', paymentId: 'PY-1' } }));
    expect(v2.recordCapture).toHaveBeenCalledWith(expect.objectContaining({ planId: 'PL-1', paymentId: 'PY-1' }));

    checkout.getAttempt.mockResolvedValueOnce({ paymentId: 'PY-legacy' } as never);
    await service.handle(event('payment.captured', { id: 'pay_2', order_id: 'order_2', notes: { planId: 'PL-2', paymentId: 'PY-legacy' } }));
    expect(planPayments.recordProviderCapture).toHaveBeenCalledWith({ planId: 'PL-2', paymentId: 'PY-legacy', providerPaymentId: 'pay_2' });
    expect(v2.recordCapture).toHaveBeenCalledTimes(1);
  });

  it('activates a legacy plan from its order, keeps it open after a failed try, and lets every error be retried', async () => {
    checkout.findAttemptByOrder.mockResolvedValue({ planId: 'PL-1', paymentId: 'PY-1', legacy: true });
    await service.handle(event('payment.failed', { id: 'pay_0', order_id: 'order_1' }));
    expect(planPayments.recordProviderCapture).not.toHaveBeenCalled();
    expect(planPayments.recordProviderFailure).toHaveBeenCalledWith({ planId: 'PL-1', paymentId: 'PY-1' });
    await service.handle(event('payment.captured', { id: 'pay_1', order_id: 'order_1' }));
    expect(planPayments.recordProviderCapture).toHaveBeenCalledWith({ planId: 'PL-1', paymentId: 'PY-1', providerPaymentId: 'pay_1' });
    planPayments.recordProviderCapture.mockRejectedValueOnce(new BookingError('PAYMENT_NEEDS_REVIEW', 'late', 409));
    await expect(service.handle(event('payment.captured', { id: 'pay_1', order_id: 'order_1' }))).rejects.toMatchObject({ code: 'PAYMENT_NEEDS_REVIEW' });
    expect(checkout.recordWebhookReceipt).not.toHaveBeenCalled();
    expect(legacy.processVerifiedRazorpayWebhook).not.toHaveBeenCalled();
  });

  it('applies an event from the Payment Service once, whichever way it arrives first', async () => {
    checkout.findAttemptByOrder.mockResolvedValue({ planId: 'PL-1', paymentId: 'PY-1' });
    const entity = { id: 'pay_1', order_id: 'order_1' };
    await service.process({ event: 'payment.captured', payload: { payment: { entity } } }, 'evt-payment.captured');
    expect(v2.recordCapture).toHaveBeenCalledWith({ planId: 'PL-1', paymentId: 'PY-1', providerPaymentId: 'pay_1', source: 'webhook' });
    await service.handle(event('payment.captured', entity));
    const ids = checkout.recordWebhookReceipt.mock.calls.map(([receipt]) => receipt.eventId);
    expect(ids).toEqual(['evt-payment.captured', 'evt-payment.captured']);
  });

  it('does not treat payment.failed as final for the order', async () => {
    checkout.findAttemptByOrder.mockResolvedValue({ planId: 'PL-1', paymentId: 'PY-1' });
    await expect(service.handle(event('payment.failed', { id: 'pay_1', order_id: 'order_1' }))).resolves.toEqual({ received: true });
    expect(v2.recordCapture).not.toHaveBeenCalled();
  });

  it('acknowledges a redelivered event without reprocessing it', async () => {
    checkout.findAttemptByOrder.mockResolvedValue({ planId: 'PL-1', paymentId: 'PY-1' });
    checkout.recordWebhookReceipt.mockResolvedValue(false);
    await expect(service.handle(event('payment.captured', { id: 'pay_1', order_id: 'order_1' }))).resolves.toEqual({ received: true, duplicate: true });
    expect(v2.recordCapture).not.toHaveBeenCalled();
  });

  it('acknowledges a definitive business rejection but releases the receipt on a transient failure so Razorpay redelivers', async () => {
    checkout.findAttemptByOrder.mockResolvedValue({ planId: 'PL-1', paymentId: 'PY-1' });
    v2.recordCapture.mockRejectedValueOnce(new BookingError('PAYMENT_AMOUNT_MISMATCH', 'mismatch', 409, undefined, false));
    await expect(service.handle(event('payment.captured', { id: 'pay_1', order_id: 'order_1' }))).resolves.toEqual({ received: true });
    expect(checkout.deleteWebhookReceipt).not.toHaveBeenCalled();

    v2.recordCapture.mockRejectedValueOnce(new BookingError('CAPACITY_OUTCOME_UNKNOWN', 'unknown', 503, undefined, true));
    await expect(service.handle(event('order.paid', { id: 'pay_1', order_id: 'order_1' }))).rejects.toMatchObject({ statusCode: 503 });
    expect(checkout.deleteWebhookReceipt).toHaveBeenCalledWith('RAZORPAY', 'evt-order.paid');
  });
});
