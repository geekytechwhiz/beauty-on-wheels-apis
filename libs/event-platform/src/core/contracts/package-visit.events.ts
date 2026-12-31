import { z } from 'zod';

import { registerEventDefinition } from '../../governance/event-registry';
import { defineEvent } from '../schema/define-event';

export const PACKAGE_VISIT_EVENT_SOURCE = 'booking-service' as const;
export const PACKAGE_VISIT_COMPLETED_EVENT_TYPE = 'PackageVisit.Completed' as const;
export const PACKAGE_VISIT_COMPLETED_EVENT_VERSION = '1.0.0' as const;
export const PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_TYPE = 'PackageVisit.CompletionReviewed' as const;
export const PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_VERSION = '1.0.0' as const;

/** Ids only. Consumers read the visit from Booking; `aggregateVersion` is the visit version after the change. */
const visitIdentity = {
  visitId: z.string().min(1),
  planId: z.string().min(1),
  customerId: z.string().min(1),
  vendorId: z.string().min(1),
  aggregateVersion: z.number().int().positive(),
};

/** The crew finished the visit. This does not mean the completion evidence was approved. */
export const PackageVisitCompletedPayloadSchema = z
  .object({ ...visitIdentity, completedAt: z.string().min(1) })
  .strict();

export type PackageVisitCompletedPayload = z.infer<typeof PackageVisitCompletedPayloadSchema>;

export const PackageVisitCompletedEvent = defineEvent(PackageVisitCompletedPayloadSchema, {
  eventType: PACKAGE_VISIT_COMPLETED_EVENT_TYPE,
  eventVersion: PACKAGE_VISIT_COMPLETED_EVENT_VERSION,
  source: PACKAGE_VISIT_EVENT_SOURCE,
  transport: 'eventbridge',
});

/** An administrator approved or rejected the completion evidence. */
export const PackageVisitCompletionReviewedPayloadSchema = z
  .object({ ...visitIdentity, decision: z.enum(['approved', 'rejected']), reviewedAt: z.string().min(1) })
  .strict();

export type PackageVisitCompletionReviewedPayload = z.infer<typeof PackageVisitCompletionReviewedPayloadSchema>;

export const PackageVisitCompletionReviewedEvent = defineEvent(PackageVisitCompletionReviewedPayloadSchema, {
  eventType: PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_TYPE,
  eventVersion: PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_VERSION,
  source: PACKAGE_VISIT_EVENT_SOURCE,
  transport: 'eventbridge',
});

for (const [eventType, eventVersion] of [
  [PACKAGE_VISIT_COMPLETED_EVENT_TYPE, PACKAGE_VISIT_COMPLETED_EVENT_VERSION],
  [PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_TYPE, PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_VERSION],
] as const) {
  registerEventDefinition({
    eventType,
    eventVersion,
    source: PACKAGE_VISIT_EVENT_SOURCE,
    transport: 'eventbridge',
    classification: 'domain',
    ownerTeam: 'booking',
    compatibility: 'strict',
  });
}
