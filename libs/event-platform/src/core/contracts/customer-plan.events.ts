import { z } from 'zod';

import { defineEvent } from '../schema/define-event';
import { registerEventDefinition } from '../../governance/event-registry';

export const CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE = 'CustomerPlan.Activated' as const;
export const CUSTOMER_PLAN_ACTIVATED_EVENT_VERSION = '1.0.0' as const;
export const CUSTOMER_PLAN_ACTIVATED_EVENT_SOURCE = 'booking-service' as const;

/**
 * A paid plan whose capacity is confirmed and whose visits are materialized.
 * Emitted once per plan from the activation transaction's outbox record.
 */
export const CustomerPlanActivatedPayloadSchema = z
  .object({
    planId: z.string().min(1),
    customerId: z.string().min(1),
    vendorId: z.string().min(1),
    offeringId: z.string().min(1),
    communityId: z.string().min(1).optional(),
    capacityEngine: z.enum(['legacy', 'v2']),
    checkoutAttemptId: z.string().min(1),
    reservationId: z.string().min(1).optional(),
    manifestId: z.string().min(1).optional(),
    paidBillingCycles: z.array(z.number().int().positive()),
    visitCount: z.number().int().nonnegative(),
    activatedAt: z.string().min(1),
    /** Earliest dated wash on the activated plan, when Booking already has one. */
    firstServiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })
  .strict();

export type CustomerPlanActivatedPayload = z.infer<typeof CustomerPlanActivatedPayloadSchema>;

export const CustomerPlanActivatedEvent = defineEvent(CustomerPlanActivatedPayloadSchema, {
  eventType: CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE,
  eventVersion: CUSTOMER_PLAN_ACTIVATED_EVENT_VERSION,
  source: CUSTOMER_PLAN_ACTIVATED_EVENT_SOURCE,
  transport: 'eventbridge',
});

export function customerPlanActivatedIdempotencyKey(planId: string): string {
  return `${CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE}:${planId}`;
}

registerEventDefinition({
  eventType: CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE,
  eventVersion: CUSTOMER_PLAN_ACTIVATED_EVENT_VERSION,
  source: CUSTOMER_PLAN_ACTIVATED_EVENT_SOURCE,
  transport: 'eventbridge',
  classification: 'domain',
  ownerTeam: 'booking',
  compatibility: 'strict',
});

export const CUSTOMER_PLAN_CANCELLED_EVENT_TYPE = 'CustomerPlan.Cancelled' as const;
export const CUSTOMER_PLAN_CANCELLED_EVENT_VERSION = '1.0.0' as const;

/** A paid plan was ended before its paid cycle was used up. Emitted once, with the cancellation's own write. */
export const CustomerPlanCancelledPayloadSchema = z
  .object({
    planId: z.string().min(1),
    customerId: z.string().min(1),
    vendorId: z.string().min(1),
    offeringId: z.string().min(1),
    communityId: z.string().min(1).optional(),
    requestedBy: z.enum(['customer', 'admin']),
    requestedAt: z.string().min(1),
    /** First civil date without service. */
    effectiveDate: z.string().min(1),
    aggregateVersion: z.number().int().positive(),
  })
  .strict();

export type CustomerPlanCancelledPayload = z.infer<typeof CustomerPlanCancelledPayloadSchema>;

export const CustomerPlanCancelledEvent = defineEvent(CustomerPlanCancelledPayloadSchema, {
  eventType: CUSTOMER_PLAN_CANCELLED_EVENT_TYPE,
  eventVersion: CUSTOMER_PLAN_CANCELLED_EVENT_VERSION,
  source: CUSTOMER_PLAN_ACTIVATED_EVENT_SOURCE,
  transport: 'eventbridge',
});

export const CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_TYPE = 'CustomerPlan.ScheduleChanged' as const;
export const CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_VERSION = '1.0.0' as const;

/** The recurring weekdays of a plan changed from a later billing cycle on. */
export const CustomerPlanScheduleChangedPayloadSchema = z
  .object({
    planId: z.string().min(1),
    customerId: z.string().min(1),
    vendorId: z.string().min(1),
    communityId: z.string().min(1).optional(),
    scheduleVersion: z.number().int().positive(),
    preferredServiceDays: z.array(z.string().min(1)).min(1),
    effectiveFromDate: z.string().min(1),
    aggregateVersion: z.number().int().positive(),
  })
  .strict();

export type CustomerPlanScheduleChangedPayload = z.infer<typeof CustomerPlanScheduleChangedPayloadSchema>;

export const CustomerPlanScheduleChangedEvent = defineEvent(CustomerPlanScheduleChangedPayloadSchema, {
  eventType: CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_TYPE,
  eventVersion: CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_VERSION,
  source: CUSTOMER_PLAN_ACTIVATED_EVENT_SOURCE,
  transport: 'eventbridge',
});

export function customerPlanCancelledIdempotencyKey(planId: string): string {
  return `${CUSTOMER_PLAN_CANCELLED_EVENT_TYPE}:${planId}`;
}

export function customerPlanScheduleChangedIdempotencyKey(planId: string, scheduleVersion: number): string {
  return `${CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_TYPE}:${planId}:${scheduleVersion}`;
}

for (const [eventType, eventVersion] of [
  [CUSTOMER_PLAN_CANCELLED_EVENT_TYPE, CUSTOMER_PLAN_CANCELLED_EVENT_VERSION],
  [CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_TYPE, CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_VERSION],
] as const) {
  registerEventDefinition({
    eventType,
    eventVersion,
    source: CUSTOMER_PLAN_ACTIVATED_EVENT_SOURCE,
    transport: 'eventbridge',
    classification: 'domain',
    ownerTeam: 'booking',
    compatibility: 'strict',
  });
}
