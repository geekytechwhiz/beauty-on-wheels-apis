import { BaseError } from '@api-hub/utils';
import type { CapacityRenewalReleaseReason } from '@api-hub/event-platform';

import { BookingError } from '../errors';
import { getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import { getCapacityScopeObligationsService } from '../services/capacity-scope-obligations.service';
import { getPlanCheckoutV2Service } from '../services/plan-checkout-v2.service';
import { getRazorpayWebhookService, type RawWebhookRequest } from '../services/razorpay-webhook.service';

const RENEWAL_RELEASE_REASONS: ReadonlySet<string> = new Set(['renewalNotPaid', 'autoRenewDisabled', 'planCancelled', 'operational']);

function v2() {
  return getPlanCheckoutV2Service(getCustomerPlansRepository());
}

/** Internal operations are IAM-invoked only; an API Gateway event means a misrouted public call. */
function isHttpEvent(event: unknown): boolean {
  return Boolean(event && typeof event === 'object' && ('httpMethod' in event || 'requestContext' in event || 'routeKey' in event));
}

function internal<T>(name: string, run: (input: Record<string, unknown>) => Promise<T>) {
  return async (event: unknown): Promise<unknown> => {
    if (isHttpEvent(event)) {
      return { error: { code: 'FORBIDDEN', message: `${name} is internal`, statusCode: 403 } };
    }
    try {
      return { data: await run((event ?? {}) as Record<string, unknown>) };
    } catch (error) {
      if (error instanceof BaseError) {
        const retryable = (error as BaseError & { retryable?: boolean }).retryable ?? error.statusCode >= 500;
        return { error: { code: error.code, message: error.message, statusCode: error.statusCode, retryable } };
      }
      return { error: { code: 'DEPENDENCY_UNAVAILABLE', message: `${name} failed`, statusCode: 503, retryable: true } };
    }
  };
}

function text(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || !value.trim() || value.length > 128) {
    throw new BookingError('VALIDATION_ERROR', `${field} is required`, 400, field, false);
  }
  return value.trim();
}

function cycle(input: Record<string, unknown>, field: string): number {
  const value = input[field];
  if (!Number.isInteger(value) || (value as number) < 2) {
    throw new BookingError('VALIDATION_ERROR', `${field} must be an integer ≥ 2`, 400, field, false);
  }
  return value as number;
}

/** Availability proves a fresh-init activation scope holds no legacy obligations. Read-only. */
export const getCapacityScopeObligations = internal('getCapacityScopeObligations', (input) =>
  getCapacityScopeObligationsService().summarize(input),
);

/** Availability asks whether money may still arrive before it expires a hold. */
export const getPlanPaymentDisposition = internal('getPlanPaymentDisposition', (input) =>
  v2().disposition(text(input, 'paymentAttemptId')),
);

export const confirmPlanRenewalCycle = internal('confirmPlanRenewalCycle', (input) =>
  v2().confirmRenewalCycle({
    planId: text(input, 'planId'),
    billingCycle: cycle(input, 'billingCycle'),
    confirmationReference: text(input, 'confirmationReference'),
    idempotencyKey: text(input, 'idempotencyKey'),
  }),
);

export const releasePlanRenewalCycles = internal('releasePlanRenewalCycles', (input) => {
  const reason = text(input, 'reason');
  if (!RENEWAL_RELEASE_REASONS.has(reason)) {
    throw new BookingError('VALIDATION_ERROR', 'reason is not a renewal release reason', 400, 'reason', false);
  }
  return v2().releaseRenewalCycles({
    planId: text(input, 'planId'),
    fromBillingCycle: cycle(input, 'fromBillingCycle'),
    reason: reason as CapacityRenewalReleaseReason,
    idempotencyKey: text(input, 'idempotencyKey'),
  });
});

/** Scheduled: drives due checkout attempts forward (expiry, lost orders, unfinished fulfilment). */
export const recoverPlanCheckouts = async (): Promise<{ processed: number; failed: number }> => v2().recoverDue();

/**
 * Public, unauthenticated route: trust comes only from the HMAC over the raw
 * body. Errors map to 4xx (bad signature) or 5xx so Razorpay redelivers.
 */
export const handleRazorpayWebhook = async (event: RawWebhookRequest): Promise<{ statusCode: number; body: string }> => {
  try {
    const result = await getRazorpayWebhookService().handle(event);
    return { statusCode: 200, body: JSON.stringify(result) };
  } catch (error) {
    if (error instanceof BaseError && error.statusCode < 500) {
      return { statusCode: error.statusCode, body: JSON.stringify({ error: { code: error.code, message: error.message } }) };
    }
    return { statusCode: 500, body: JSON.stringify({ error: { code: 'WEBHOOK_PROCESSING_FAILED', message: 'Webhook will be retried' } }) };
  }
};
