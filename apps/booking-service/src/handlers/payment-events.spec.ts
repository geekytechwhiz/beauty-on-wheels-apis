import type { SQSEvent } from 'aws-lambda';

import { getRazorpayWebhookService } from '../services/razorpay-webhook.service';
import { applyPaymentEvents } from './payment-events';

jest.mock('../services/razorpay-webhook.service');

const process = jest.fn();

/** Same message the Payment Service publishes for a Booking order. */
function message(data: Record<string, unknown> = {}) {
  return {
    eventId: 'evt_1',
    eventType: 'ProviderPaymentCaptured',
    occurredAt: '2026-12-31T00:00:00.000Z',
    source: 'aps1-crih-payment-service',
    data: {
      provider: 'RAZORPAY',
      providerEventId: 'evt_1',
      providerEventType: 'payment.captured',
      providerOrderId: 'order_1',
      providerPaymentId: 'pay_1',
      amount: 50000,
      currency: 'INR',
      notes: { planId: 'PL-1', paymentId: 'PY-1' },
      ...data,
    },
  };
}
const batch = (...bodies: unknown[]) => ({
  Records: bodies.map((body, index) => ({ messageId: `m${index}`, body: typeof body === 'string' ? body : JSON.stringify(body) })),
}) as unknown as SQSEvent;

describe('applyPaymentEvents', () => {
  beforeEach(() => {
    process.mockReset().mockResolvedValue({ received: true });
    jest.mocked(getRazorpayWebhookService).mockReturnValue({ process } as never);
  });

  it('applies a capture under the Razorpay event id', async () => {
    await expect(applyPaymentEvents(batch(message()))).resolves.toEqual({ batchItemFailures: [] });
    expect(process).toHaveBeenCalledWith({
      event: 'payment.captured',
      payload: { payment: { entity: {
        id: 'pay_1', order_id: 'order_1', amount: 50000, currency: 'INR', notes: { planId: 'PL-1', paymentId: 'PY-1' },
      } } },
    }, 'evt_1');
  });

  it('retries only the messages that failed or cannot be read', async () => {
    process.mockRejectedValueOnce(new Error('unavailable'));
    await expect(applyPaymentEvents(batch(message(), 'not json', message({ providerOrderId: '' }), message())))
      .resolves.toEqual({ batchItemFailures: [{ itemIdentifier: 'm0' }, { itemIdentifier: 'm1' }, { itemIdentifier: 'm2' }] });
    expect(process).toHaveBeenCalledTimes(2);
  });
});
