import {
  customerPlanActivatedIdempotencyKey,
  CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWED_EVENT_TYPE,
  CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE,
  type CustomerPlanPaymentFailedPayload,
  type CustomerPlanRenewalDuePayload,
  type CustomerPlanRenewedPayload,
  type CustomerPlanSwitchPaymentDuePayload,
} from '@api-hub/event-platform';

import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { lifecycleEventsEnabled } from '../configs/visit-review.config';
import type { CustomerPlanRecord, PlanPaymentRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import type { CustomerPlanActivationOutboxRecord } from '../types/plan-checkout.types';
import type { PlanRenewalRecord } from '../types/plan-renewal.types';

const OUTBOX_CLEANUP_SECONDS = 30 * 24 * 60 * 60;
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;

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
  | { change: 'switchPaymentDue'; payload: CustomerPlanSwitchPaymentDuePayload }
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

/** Once per request to switch: asking for another package is a new fact. */
export function switchPaymentDueOutbox(
  plan: Pick<CustomerPlanRecord, 'planId' | 'customerId'>,
  due: { requestedAt: string; startsOn: string },
  nowIso: string,
): PlanBillingOutboxItem {
  const { planId, customerId } = plan;
  return {
    ...envelope(CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE, planId, due.requestedAt, nowIso),
    change: 'switchPaymentDue',
    payload: { planId, customerId, requestedAt: due.requestedAt, startsOn: due.startsOn, occurredAt: nowIso },
  };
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

export type PlanActivationOutboxItem = CustomerPlanActivationOutboxRecord & {
  PK: string;
  SK: string;
  createdAt: string;
  expiresAt: number;
};

/** Activation of a plan sold on the legacy capacity engine. V2 checkouts write their own in `activate`. */
export function legacyActivationOutbox(
  plan: CustomerPlanRecord,
  paymentId: string,
  visits: PackageVisitRecord[],
  nowIso: string,
): PlanActivationOutboxItem[] {
  if (!lifecycleEventsEnabled()) return [];
  const { planId, customerId, vendorId } = plan;
  const firstServiceDate = visits.map((visit) => visit.serviceDate).filter((date) => date && CIVIL_DATE.test(date)).sort()[0];
  const key = customerPlanActivatedIdempotencyKey(planId);
  return [{
    PK: `CUSTOMER_PLAN#${planId}`,
    SK: 'OUTBOX#PLAN_ACTIVATED',
    entityType: 'CustomerPlanActivationOutbox',
    eventId: key,
    idempotencyKey: key,
    correlationId: paymentId,
    createdAt: nowIso,
    expiresAt: Math.floor(Date.parse(nowIso) / 1000) + OUTBOX_CLEANUP_SECONDS,
    payload: {
      planId,
      customerId,
      vendorId,
      offeringId: plan.offeringId || plan.packageId,
      ...(plan.location.communityId ? { communityId: plan.location.communityId } : {}),
      capacityEngine: CAPACITY_ENGINE.LEGACY,
      checkoutAttemptId: paymentId,
      paidBillingCycles: [1],
      visitCount: visits.length,
      activatedAt: nowIso,
      ...(firstServiceDate ? { firstServiceDate } : {}),
    },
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
