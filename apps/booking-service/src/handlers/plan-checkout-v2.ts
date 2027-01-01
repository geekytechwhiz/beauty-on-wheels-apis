import { createLogger } from '@api-hub/observability';
import { BaseError } from '@api-hub/utils';

import { BookingError } from '../errors';
import { getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import { getCapacityScopeObligationsService } from '../services/capacity-scope-obligations.service';
import { getPlanCheckoutV2Service } from '../services/plan-checkout-v2.service';
import { getPlanRenewalsService } from '../services/plan-renewals.service';
import { PlanSwitchNoticeService, PlanSwitchService } from '../services/plan-switch.service';
import { getRazorpayWebhookService, type RawWebhookRequest } from '../services/razorpay-webhook.service';
import { getVisitAgendaService } from '../services/visit-agenda.service';
import { getVisitExecutionSnapshotService } from '../services/visit-execution-snapshot.service';
import { getVisitGenerationService } from '../services/visit-generation.service';
import { getVisitTransferService } from '../services/visit-transfer.service';

const logger = createLogger({ service: 'plan-checkout-v2-handlers', redactPII: true });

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

/** Availability proves a fresh-init activation scope holds no legacy obligations. Read-only. */
export const getCapacityScopeObligations = internal('getCapacityScopeObligations', (input) =>
  getCapacityScopeObligationsService().summarize(input),
);

/** Availability asks whether money may still arrive before it expires a hold. */
export const getPlanPaymentDisposition = internal('getPlanPaymentDisposition', (input) =>
  v2().disposition(text(input, 'paymentAttemptId')),
);

/** Review Service reads what was delivered before it accepts a customer review. Read-only. */
export const getVisitExecutionSnapshot = internal('getVisitExecutionSnapshot', (input) =>
  getVisitExecutionSnapshotService().get({ planId: text(input, 'planId'), visitId: text(input, 'visitId') }),
);

/** Notification Service reads the paid visits of one date for reminders and daily summaries. Read-only. */
export const getVisitAgenda = internal('getVisitAgenda', (input) => getVisitAgendaService().list(input));

/**
 * Scheduled: drives due checkout attempts forward (expiry, lost orders, unfinished fulfilment),
 * then resumes fenced visit allocation transfers, then opens, lapses and extends plan renewals, then
 * tells customers whose switched plan can be paid, then queues the rolling plans whose next visits are due.
 * A failure in one kind of work never blocks the others.
 */
export const recoverPlanCheckouts = async (): Promise<{
  processed: number;
  failed: number;
  transfers?: { processed: number; failed: number };
  renewals?: { processed: number; failed: number };
  switchNotices?: { processed: number; failed: number };
  visitGeneration?: { dispatched: number; failed: number };
}> => {
  const checkouts = await v2().recoverDue();
  const transfers = await independently('visit_transfer_recovery_unavailable', () => getVisitTransferService().recoverDue());
  const renewals = await independently('plan_renewal_work_unavailable', () => getPlanRenewalsService(getCustomerPlansRepository()).runDue());
  const switchNotices = await independently('plan_switch_notice_unavailable', () => {
    const plans = getCustomerPlansRepository();
    return new PlanSwitchNoticeService(plans, new PlanSwitchService(plans)).runDue();
  });
  const visitGeneration = await independently('visit_generation_dispatch_unavailable', () => getVisitGenerationService().dispatchDue());
  return { ...checkouts, ...(transfers ? { transfers } : {}), ...(renewals ? { renewals } : {}), ...(switchNotices ? { switchNotices } : {}), ...(visitGeneration ? { visitGeneration } : {}) };
};

async function independently<T>(event: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    logger.error({ event, error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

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
