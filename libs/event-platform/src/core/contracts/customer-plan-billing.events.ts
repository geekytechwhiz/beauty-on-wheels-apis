import { z } from 'zod';

import { registerEventDefinition } from '../../governance/event-registry';
import { defineEvent } from '../schema/define-event';

export const CUSTOMER_PLAN_BILLING_EVENT_SOURCE = 'booking-service' as const;
export const CUSTOMER_PLAN_BILLING_EVENT_VERSION = '1.0.0' as const;
export const CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE = 'CustomerPlan.RenewalDue' as const;
export const CUSTOMER_PLAN_RENEWED_EVENT_TYPE = 'CustomerPlan.Renewed' as const;
export const CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE = 'CustomerPlan.PaymentFailed' as const;
export const CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE = 'CustomerPlan.SwitchPaymentDue' as const;

const id = z.string().min(1);
const plan = { planId: id, customerId: id, occurredAt: id };
const billingCycle = z.number().int().positive();

/** The next billing cycle can be paid now. Amounts are read from Booking, never from the event. */
export const CustomerPlanRenewalDuePayloadSchema = z
  .object({ ...plan, billingCycle, cycleStartDate: id, payBy: id })
  .strict();
export type CustomerPlanRenewalDuePayload = z.infer<typeof CustomerPlanRenewalDuePayloadSchema>;

/** A later billing cycle was paid and its reserved capacity confirmed. */
export const CustomerPlanRenewedPayloadSchema = z.object({ ...plan, billingCycle, paymentId: id }).strict();
export type CustomerPlanRenewedPayload = z.infer<typeof CustomerPlanRenewedPayloadSchema>;

/** A payment attempt ended without money. Not emitted when the customer cancelled or simply left. */
export const CustomerPlanPaymentFailedPayloadSchema = z
  .object({ ...plan, paymentId: id, billingCycle: billingCycle.optional() })
  .strict();
export type CustomerPlanPaymentFailedPayload = z.infer<typeof CustomerPlanPaymentFailedPayloadSchema>;

/** The package a car switches to can be bought now. `planId` is the plan being left; it stays the car's plan until then. */
export const CustomerPlanSwitchPaymentDuePayloadSchema = z.object({ ...plan, requestedAt: id, startsOn: id }).strict();
export type CustomerPlanSwitchPaymentDuePayload = z.infer<typeof CustomerPlanSwitchPaymentDuePayloadSchema>;

const meta = <T extends string>(eventType: T) => ({
  eventType,
  eventVersion: CUSTOMER_PLAN_BILLING_EVENT_VERSION,
  source: CUSTOMER_PLAN_BILLING_EVENT_SOURCE,
  transport: 'eventbridge' as const,
});

export const CustomerPlanRenewalDueEvent = defineEvent(CustomerPlanRenewalDuePayloadSchema, meta(CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE));
export const CustomerPlanRenewedEvent = defineEvent(CustomerPlanRenewedPayloadSchema, meta(CUSTOMER_PLAN_RENEWED_EVENT_TYPE));
export const CustomerPlanPaymentFailedEvent = defineEvent(CustomerPlanPaymentFailedPayloadSchema, meta(CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE));
export const CustomerPlanSwitchPaymentDueEvent = defineEvent(CustomerPlanSwitchPaymentDuePayloadSchema, meta(CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE));

for (const eventType of [
  CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWED_EVENT_TYPE,
  CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE,
  CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE,
]) {
  registerEventDefinition({
    eventType,
    eventVersion: CUSTOMER_PLAN_BILLING_EVENT_VERSION,
    source: CUSTOMER_PLAN_BILLING_EVENT_SOURCE,
    transport: 'eventbridge',
    classification: 'domain',
    ownerTeam: 'booking',
    compatibility: 'strict',
  });
}
