import {
  CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWED_EVENT_TYPE,
  type CustomerPlanPaymentFailedPayload,
  type CustomerPlanRenewalDuePayload,
  type CustomerPlanRenewedPayload,
} from '@api-hub/event-platform';

import { lifecycleEventsEnabled } from '../configs/visit-review.config';
import type { PlanPaymentRecord } from '../types/customer-plan.types';
import type { PlanRenewalRecord } from '../types/plan-renewal.types';

const OUTBOX_CLEANUP_SECONDS = 30 * 24 * 60 * 60;

export type PlanBillingOutboxItem = {
  PK: string;
  SK: string;
  entityType: 'CustomerPlanBillingOutbox';
  eventId: string;
  idempotencyKey: string;
  correlationId: string;
  createdAt: string;
  expiresAt: number;
} & (
  | { change: 'renewalDue'; payload: CustomerPlanRenewalDuePayload }
  | { change: 'renewed'; payload: CustomerPlanRenewedPayload }
  | { change: 'paymentFailed'; payload: CustomerPlanPaymentFailedPayload }
);

function envelope(eventType: string, planId: string, fact: string | number, nowIso: string) {
  const key = `${eventType}:${planId}:${fact}`;
  return {
    PK: `CUSTOMER_PLAN#${planId}`,
    SK: `OUTBOX#${eventType}#${fact}`,
    entityType: 'CustomerPlanBillingOutbox' as const,
    eventId: key,
    idempotencyKey: key,
    correlationId: planId,
    createdAt: nowIso,
    expiresAt: Math.floor(Date.parse(nowIso) / 1000) + OUTBOX_CLEANUP_SECONDS,
  };
}

export function renewalDueOutbox(renewal: PlanRenewalRecord, nowIso: string): PlanBillingOutboxItem[] {
  if (!lifecycleEventsEnabled()) return [];
  const { planId, customerId, billingCycle, cycleStartDate, payBy } = renewal;
  return [{
    ...envelope(CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE, planId, billingCycle, nowIso),
    change: 'renewalDue',
    payload: { planId, customerId, billingCycle, cycleStartDate, payBy, occurredAt: nowIso },
  }];
}

export function renewedOutbox(payment: PlanPaymentRecord, billingCycle: number, nowIso: string): PlanBillingOutboxItem[] {
  if (!lifecycleEventsEnabled()) return [];
  const { planId, customerId, paymentId } = payment;
  return [{
    ...envelope(CUSTOMER_PLAN_RENEWED_EVENT_TYPE, planId, billingCycle, nowIso),
    change: 'renewed',
    payload: { planId, customerId, billingCycle, paymentId, occurredAt: nowIso },
  }];
}

/** Only for an attempt the provider refused. A customer who cancels or leaves is not told that a payment failed. */
export function paymentFailedOutbox(payment: PlanPaymentRecord, nowIso: string): PlanBillingOutboxItem[] {
  if (!lifecycleEventsEnabled()) return [];
  const { planId, customerId, paymentId, billingCycle } = payment;
  return [{
    ...envelope(CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE, planId, paymentId, nowIso),
    change: 'paymentFailed',
    payload: { planId, customerId, paymentId, ...(billingCycle ? { billingCycle } : {}), occurredAt: nowIso },
  }];
}
