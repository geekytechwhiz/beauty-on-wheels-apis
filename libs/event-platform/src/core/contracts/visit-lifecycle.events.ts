import { z } from 'zod';

import { registerEventDefinition } from '../../governance/event-registry';
import { defineEvent } from '../schema/define-event';

export const VISIT_LIFECYCLE_EVENT_SOURCE = 'booking-service' as const;
export const VISIT_LIFECYCLE_EVENT_VERSION = '1.0.0' as const;

export const PACKAGE_VISIT_STARTED_EVENT_TYPE = 'PackageVisit.Started' as const;
export const PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE = 'PackageVisit.Rescheduled' as const;
export const PACKAGE_VISIT_CANCELLED_EVENT_TYPE = 'PackageVisit.Cancelled' as const;
export const PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE = 'PackageVisit.CrewAssignmentChanged' as const;
export const VISIT_ISSUE_REPORTED_EVENT_TYPE = 'VisitIssue.Reported' as const;
export const VISIT_ISSUE_UPDATED_EVENT_TYPE = 'VisitIssue.Updated' as const;

const id = z.string().min(1);
const civilDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Ids and schedule facts only. `aggregateVersion` is the visit version after the change. */
const visit = {
  visitId: id,
  planId: id,
  customerId: id,
  vendorId: id,
  aggregateVersion: z.number().int().positive(),
  occurredAt: id,
};

export const PackageVisitStartedPayloadSchema = z.object(visit).strict();
export type PackageVisitStartedPayload = z.infer<typeof PackageVisitStartedPayloadSchema>;

/** The date or window of one scheduled visit moved. Whole-plan weekday changes are `CustomerPlan.ScheduleChanged`. */
export const PackageVisitRescheduledPayloadSchema = z
  .object({
    ...visit,
    previousServiceDate: civilDate,
    serviceDate: civilDate,
    previousCrewId: id.optional(),
    crewId: id.optional(),
  })
  .strict();
export type PackageVisitRescheduledPayload = z.infer<typeof PackageVisitRescheduledPayloadSchema>;

/** One visit was cancelled on its own. Visits that end with their plan are covered by `CustomerPlan.Cancelled`. */
export const PackageVisitCancelledPayloadSchema = z
  .object({
    ...visit,
    requestedBy: z.enum(['customer', 'vendor']),
    previousServiceDate: civilDate.optional(),
    previousCrewId: id.optional(),
  })
  .strict();
export type PackageVisitCancelledPayload = z.infer<typeof PackageVisitCancelledPayloadSchema>;

/** The crew of one visit was set, replaced or removed. */
export const PackageVisitCrewAssignmentChangedPayloadSchema = z
  .object({
    ...visit,
    /** `automatic` is the default-crew rule; the other two are a person's decision. */
    cause: z.enum(['manager', 'transfer', 'automatic']),
    /** Shared by the visits changed in one action, so consumers can report them together. */
    changeGroupId: id,
    serviceDate: civilDate.optional(),
    previousCrewId: id.optional(),
    crewId: id.optional(),
  })
  .strict();
export type PackageVisitCrewAssignmentChangedPayload = z.infer<typeof PackageVisitCrewAssignmentChangedPayloadSchema>;

/** The description and attachments stay in Booking. */
const issue = {
  issueId: id,
  vendorId: id,
  visitId: id.optional(),
  planId: id.optional(),
  customerId: id.optional(),
  issueType: z.enum([
    'accessProblem',
    'customerUnavailable',
    'equipmentProblem',
    'safetyConcern',
    'vehicleDamage',
    'capacityShortfall',
    'paymentQuery',
    'other',
  ]),
  reporterUserId: id,
  reporterRole: z.enum(['vendorOwner', 'crew', 'admin']),
  aggregateVersion: z.number().int().positive(),
  occurredAt: id,
};

export const VisitIssueReportedPayloadSchema = z.object({ ...issue, blocksVisit: z.boolean() }).strict();
export type VisitIssueReportedPayload = z.infer<typeof VisitIssueReportedPayloadSchema>;

export const VisitIssueUpdatedPayloadSchema = z
  .object({ ...issue, change: z.enum(['triaged', 'assigned', 'actionRequested', 'resolved']) })
  .strict();
export type VisitIssueUpdatedPayload = z.infer<typeof VisitIssueUpdatedPayloadSchema>;

const meta = <T extends string>(eventType: T) => ({
  eventType,
  eventVersion: VISIT_LIFECYCLE_EVENT_VERSION,
  source: VISIT_LIFECYCLE_EVENT_SOURCE,
  transport: 'eventbridge' as const,
});

export const PackageVisitStartedEvent = defineEvent(PackageVisitStartedPayloadSchema, meta(PACKAGE_VISIT_STARTED_EVENT_TYPE));
export const PackageVisitRescheduledEvent = defineEvent(PackageVisitRescheduledPayloadSchema, meta(PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE));
export const PackageVisitCancelledEvent = defineEvent(PackageVisitCancelledPayloadSchema, meta(PACKAGE_VISIT_CANCELLED_EVENT_TYPE));
export const PackageVisitCrewAssignmentChangedEvent = defineEvent(
  PackageVisitCrewAssignmentChangedPayloadSchema,
  meta(PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE),
);
export const VisitIssueReportedEvent = defineEvent(VisitIssueReportedPayloadSchema, meta(VISIT_ISSUE_REPORTED_EVENT_TYPE));
export const VisitIssueUpdatedEvent = defineEvent(VisitIssueUpdatedPayloadSchema, meta(VISIT_ISSUE_UPDATED_EVENT_TYPE));

for (const eventType of [
  PACKAGE_VISIT_STARTED_EVENT_TYPE,
  PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE,
  PACKAGE_VISIT_CANCELLED_EVENT_TYPE,
  PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE,
  VISIT_ISSUE_REPORTED_EVENT_TYPE,
  VISIT_ISSUE_UPDATED_EVENT_TYPE,
]) {
  registerEventDefinition({
    eventType,
    eventVersion: VISIT_LIFECYCLE_EVENT_VERSION,
    source: VISIT_LIFECYCLE_EVENT_SOURCE,
    transport: 'eventbridge',
    classification: 'domain',
    ownerTeam: 'booking',
    compatibility: 'strict',
  });
}
