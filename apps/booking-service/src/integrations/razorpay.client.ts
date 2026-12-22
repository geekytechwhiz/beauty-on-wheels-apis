import { createHmac, timingSafeEqual } from 'crypto';

import { env } from '../configs/env.config';
import { BookingError } from '../errors';

export type RazorpayOrder = {
  id: string;
  amount: number;
  currency: string;
  receipt: string;
  status: string;
};

export type RazorpayPaymentStatus = 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';

export type RazorpayPayment = {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  status: RazorpayPaymentStatus | string;
  captured: boolean;
  amountRefunded: number;
};

export type RazorpayOrderState = RazorpayOrder & {
  amountPaid: number;
  amountDue: number;
};

export type RazorpayRefund = {
  id: string;
  paymentId: string;
  amount: number;
  status: string;
};

/**
 * Definitive provider answer for an order request: no order exists. Network
 * failures, throttling and 5xx stay PAYMENT_PROVIDER_UNAVAILABLE (outcome unknown).
 */
export function isDefinitiveProviderRejection(error: unknown): boolean {
  return error instanceof BookingError && error.code === 'PAYMENT_PROVIDER_REJECTED';
}

export type RazorpayGateway = {
  createOrder(input: {
    amountPaise: number;
    currency: string;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<RazorpayOrder>;
  verifyPaymentSignature(input: {
    orderId: string;
    paymentId: string;
    signature: string;
  }): boolean;
  verifyWebhookSignature(rawBody: string, signature: string): boolean;
  publicKeyId(): string;
  isConfigured(): boolean;
  /** Provider truth for a payment; never trust client- or webhook-supplied amounts. */
  fetchPayment(paymentId: string): Promise<RazorpayPayment>;
  fetchOrder(orderId: string): Promise<RazorpayOrderState>;
  fetchOrderPayments(orderId: string): Promise<RazorpayPayment[]>;
  /** Orders created with this receipt (recovers an order whose creation response was lost). */
  findOrdersByReceipt(receipt: string): Promise<RazorpayOrderState[]>;
  createRefund(input: { paymentId: string; amountPaise: number; receipt: string; notes: Record<string, string> }): Promise<RazorpayRefund>;
};

export class HttpRazorpayGateway implements RazorpayGateway {
  isConfigured(): boolean {
    return Boolean(env.RAZORPAY_KEY_ID?.trim() && env.RAZORPAY_KEY_SECRET?.trim());
  }

  publicKeyId(): string {
    const key = env.RAZORPAY_KEY_ID?.trim();
    if (!key) {
      throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay key id is not configured', 503);
    }
    return key;
  }

  async createOrder(input: {
    amountPaise: number;
    currency: string;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<RazorpayOrder> {
    if (!this.isConfigured()) {
      throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay credentials are not configured', 503);
    }
    if (!Number.isInteger(input.amountPaise) || input.amountPaise < 100) {
      throw new BookingError('PAYMENT_AMOUNT_INVALID', 'Razorpay amount must be at least 100 paise', 400);
    }

    const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
    let response: Response;
    try {
      response = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: input.amountPaise,
          currency: input.currency.toUpperCase(),
          receipt: input.receipt.slice(0, 40),
          notes: input.notes,
          payment_capture: 1,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay order create failed to connect', 502, undefined, true);
    }

    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (response.status === 429 || response.status >= 500) {
      throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay order create outcome is unknown', 502, undefined, true);
    }
    if (!response.ok) {
      const description = typeof body.error === 'object' && body.error && 'description' in body.error
        ? String((body.error as { description?: unknown }).description ?? 'Razorpay rejected the order')
        : 'Razorpay rejected the order';
      throw new BookingError('PAYMENT_PROVIDER_REJECTED', description, 502, undefined, true);
    }

    const id = typeof body.id === 'string' ? body.id : '';
    const amount = typeof body.amount === 'number' ? body.amount : NaN;
    const currency = typeof body.currency === 'string' ? body.currency : '';
    const receipt = typeof body.receipt === 'string' ? body.receipt : input.receipt;
    const status = typeof body.status === 'string' ? body.status : 'created';
    if (!id || !Number.isInteger(amount) || !currency) {
      throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay returned an incomplete order', 502);
    }
    return { id, amount, currency, receipt, status };
  }

  async fetchPayment(paymentId: string): Promise<RazorpayPayment> {
    return toPayment(await this.get(`/payments/${encodeURIComponent(paymentId)}`));
  }

  async fetchOrder(orderId: string): Promise<RazorpayOrderState> {
    return toOrderState(await this.get(`/orders/${encodeURIComponent(orderId)}`));
  }

  async fetchOrderPayments(orderId: string): Promise<RazorpayPayment[]> {
    const body = await this.get(`/orders/${encodeURIComponent(orderId)}/payments`);
    return (Array.isArray(body.items) ? body.items : []).map((item) => toPayment(item as Record<string, unknown>));
  }

  async findOrdersByReceipt(receipt: string): Promise<RazorpayOrderState[]> {
    const body = await this.get(`/orders?receipt=${encodeURIComponent(receipt.slice(0, 40))}`);
    return (Array.isArray(body.items) ? body.items : []).map((item) => toOrderState(item as Record<string, unknown>));
  }

  async createRefund(input: { paymentId: string; amountPaise: number; receipt: string; notes: Record<string, string> }): Promise<RazorpayRefund> {
    const body = await this.request('POST', `/payments/${encodeURIComponent(input.paymentId)}/refund`, {
      amount: input.amountPaise,
      receipt: input.receipt.slice(0, 40),
      notes: input.notes,
    });
    const id = typeof body.id === 'string' ? body.id : '';
    if (!id) throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay returned an incomplete refund', 502);
    return {
      id,
      paymentId: typeof body.payment_id === 'string' ? body.payment_id : input.paymentId,
      amount: typeof body.amount === 'number' ? body.amount : input.amountPaise,
      status: typeof body.status === 'string' ? body.status : 'pending',
    };
  }

  private get(path: string): Promise<Record<string, unknown>> {
    return this.request('GET', path);
  }

  private async request(method: 'GET' | 'POST', path: string, payload?: unknown): Promise<Record<string, unknown>> {
    if (!this.isConfigured()) {
      throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay credentials are not configured', 503);
    }
    const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
    let response: Response;
    try {
      response = await fetch(`https://api.razorpay.com/v1${path}`, {
        method,
        headers: { Authorization: `Basic ${auth}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay request failed to connect', 502, undefined, true);
    }
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (response.status === 404) {
      throw new BookingError('PAYMENT_PROVIDER_NOT_FOUND', 'Razorpay has no such resource', 404, undefined, false);
    }
    if (!response.ok) {
      throw new BookingError(
        response.status >= 500 || response.status === 429 ? 'PAYMENT_PROVIDER_UNAVAILABLE' : 'PAYMENT_PROVIDER_REJECTED',
        'Razorpay request was not accepted',
        502,
        undefined,
        response.status >= 500 || response.status === 429,
      );
    }
    return body;
  }

  verifyPaymentSignature(input: {
    orderId: string;
    paymentId: string;
    signature: string;
  }): boolean {
    const secret = env.RAZORPAY_KEY_SECRET?.trim();
    if (!secret || !input.orderId || !input.paymentId || !input.signature) return false;
    const expected = createHmac('sha256', secret)
      .update(`${input.orderId}|${input.paymentId}`)
      .digest('hex');
    return equalHex(expected, input.signature);
  }

  verifyWebhookSignature(rawBody: string, signature: string): boolean {
    const secret = env.RAZORPAY_WEBHOOK_SECRET?.trim();
    if (!secret || !rawBody || !signature) return false;
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    return equalHex(expected, signature);
  }
}

function num(value: unknown, fallback = NaN): number {
  return typeof value === 'number' ? value : fallback;
}

function toPayment(body: Record<string, unknown>): RazorpayPayment {
  const id = typeof body.id === 'string' ? body.id : '';
  if (!id) throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay returned an incomplete payment', 502);
  return {
    id,
    orderId: typeof body.order_id === 'string' ? body.order_id : '',
    amount: num(body.amount),
    currency: typeof body.currency === 'string' ? body.currency : '',
    status: typeof body.status === 'string' ? body.status : '',
    captured: body.captured === true,
    amountRefunded: num(body.amount_refunded, 0),
  };
}

function toOrderState(body: Record<string, unknown>): RazorpayOrderState {
  const id = typeof body.id === 'string' ? body.id : '';
  if (!id) throw new BookingError('PAYMENT_PROVIDER_UNAVAILABLE', 'Razorpay returned an incomplete order', 502);
  return {
    id,
    amount: num(body.amount),
    currency: typeof body.currency === 'string' ? body.currency : '',
    receipt: typeof body.receipt === 'string' ? body.receipt : '',
    status: typeof body.status === 'string' ? body.status : '',
    amountPaid: num(body.amount_paid, 0),
    amountDue: num(body.amount_due, 0),
  };
}

function equalHex(expected: string, actual: string): boolean {
  try {
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(actual, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

let gateway: RazorpayGateway | undefined;

export function getRazorpayGateway(): RazorpayGateway {
  if (!gateway) gateway = new HttpRazorpayGateway();
  return gateway;
}

/** A real checkout is available only when the selected provider has credentials. */
export function isRazorpayCheckoutConfigured(): boolean {
  return env.PAYMENT_PROVIDER.trim().toUpperCase() === 'RAZORPAY'
    && getRazorpayGateway().isConfigured();
}

export function setRazorpayGatewayForTests(value: RazorpayGateway | undefined) {
  gateway = value;
}
