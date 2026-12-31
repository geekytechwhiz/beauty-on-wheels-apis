import { z } from 'zod';

import { registerEventDefinition } from '../../governance/event-registry';
import { defineEvent } from '../schema/define-event';

export const REVIEW_EVENT_SOURCE = 'review-service' as const;
export const REVIEW_EVENT_VERSION = '1.0.0' as const;
export const REVIEW_SUBMITTED_EVENT_TYPE = 'Review.Submitted' as const;
export const REVIEW_REVISED_EVENT_TYPE = 'Review.Revised' as const;
export const REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE = 'ReviewTemplate.Published' as const;
export const QUALITY_CASE_OPENED_EVENT_TYPE = 'QualityCase.Opened' as const;
export const QUALITY_CASE_REPORT_ADDED_EVENT_TYPE = 'QualityCase.ReportAdded' as const;

/** Consumers must not notify anyone for `replay` or `backfill`. */
const origin = z.enum(['live', 'replay', 'backfill']);

/** Ids only. Ratings, tags and comments are read from the review-service by those allowed to see them. */
const reviewChange = z
  .object({
    reviewId: z.string().min(1),
    revision: z.number().int().positive(),
    subjectType: z.enum(['packageVisit']),
    planId: z.string().min(1),
    visitId: z.string().min(1),
    customerId: z.string().min(1),
    vendorId: z.string().min(1),
    occurredAt: z.string().min(1),
    origin,
  })
  .strict();
export type ReviewChangePayload = z.infer<typeof reviewChange>;

const qualityCaseChange = z
  .object({
    caseId: z.string().min(1),
    aggregateVersion: z.number().int().positive(),
    incidentGroup: z.enum(['vehicleDamage', 'serviceNotPerformed', 'general']),
    severity: z.enum(['critical', 'high', 'medium']),
    planId: z.string().min(1),
    visitId: z.string().min(1),
    customerId: z.string().min(1),
    vendorId: z.string().min(1),
    occurredAt: z.string().min(1),
    origin,
  })
  .strict();
export type QualityCaseChangePayload = z.infer<typeof qualityCaseChange>;

const templatePublished = z
  .object({
    templateId: z.string().min(1),
    version: z.number().int().positive(),
    scopeKey: z.string().min(1),
    effectiveFrom: z.string().min(1),
    occurredAt: z.string().min(1),
  })
  .strict();
export type ReviewTemplatePublishedPayload = z.infer<typeof templatePublished>;

const meta = <T extends string>(eventType: T) => ({
  eventType,
  eventVersion: REVIEW_EVENT_VERSION,
  source: REVIEW_EVENT_SOURCE,
  transport: 'eventbridge' as const,
});

// defineEvent attaches metadata to the schema object, so each event needs its own instance.
export const ReviewSubmittedEvent = defineEvent(reviewChange.clone(), meta(REVIEW_SUBMITTED_EVENT_TYPE));
export const ReviewRevisedEvent = defineEvent(reviewChange.clone(), meta(REVIEW_REVISED_EVENT_TYPE));
export const ReviewTemplatePublishedEvent = defineEvent(templatePublished, meta(REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE));
export const QualityCaseOpenedEvent = defineEvent(qualityCaseChange.clone(), meta(QUALITY_CASE_OPENED_EVENT_TYPE));
export const QualityCaseReportAddedEvent = defineEvent(qualityCaseChange.clone(), meta(QUALITY_CASE_REPORT_ADDED_EVENT_TYPE));

for (const eventType of [
  REVIEW_SUBMITTED_EVENT_TYPE,
  REVIEW_REVISED_EVENT_TYPE,
  REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE,
  QUALITY_CASE_OPENED_EVENT_TYPE,
  QUALITY_CASE_REPORT_ADDED_EVENT_TYPE,
]) {
  registerEventDefinition({
    ...meta(eventType),
    classification: 'domain',
    ownerTeam: 'review',
    compatibility: 'strict',
  });
}
