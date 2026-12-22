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
