/** Enum values are camelCase on the wire and in DynamoDB. Tag, issue, metric and error codes are SCREAMING_SNAKE. */

export const SUBJECT_TYPE = { PACKAGE_VISIT: 'packageVisit' } as const;

export const ELIGIBILITY_STATE = {
  INELIGIBLE: 'ineligible',
  ELIGIBLE: 'eligible',
  REVIEWED: 'reviewed',
  /** Computed from `expiresAt`; never stored. */
  EXPIRED: 'expired',
  /** The completion was rejected before the customer reviewed it. */
  REVOKED: 'revoked',
} as const;
export type EligibilityState = (typeof ELIGIBILITY_STATE)[keyof typeof ELIGIBILITY_STATE];

/** Operations' check of the completion evidence, which Booking owns. */
export const COMPLETION_CHECK = { PENDING_REVIEW: 'pendingReview', APPROVED: 'approved', REJECTED: 'rejected' } as const;
export type CompletionCheck = (typeof COMPLETION_CHECK)[keyof typeof COMPLETION_CHECK];

export const REVIEW_STATUS = { SUBMITTED: 'submitted', REDACTED: 'redacted' } as const;
export type ReviewStatus = (typeof REVIEW_STATUS)[keyof typeof REVIEW_STATUS];

export const ATTRIBUTION_STATUS = {
  /** Crew and the people who worked are both on record. */
  KNOWN: 'known',
  /** Crew only. */
  PARTIAL: 'partial',
  UNKNOWN: 'unknown',
} as const;
export type AttributionStatus = (typeof ATTRIBUTION_STATUS)[keyof typeof ATTRIBUTION_STATUS];

export const TEMPLATE_STATUS = { DRAFT: 'draft', PUBLISHED: 'published', ARCHIVED: 'archived' } as const;
export type TemplateStatus = (typeof TEMPLATE_STATUS)[keyof typeof TEMPLATE_STATUS];

export const ISSUE_CODE = {
  VEHICLE_DAMAGE: 'VEHICLE_DAMAGE',
  SERVICE_NOT_PERFORMED: 'SERVICE_NOT_PERFORMED',
  INCOMPLETE_WASH: 'INCOMPLETE_WASH',
  WATER_MARKS: 'WATER_MARKS',
  WHEELS_NOT_CLEANED: 'WHEELS_NOT_CLEANED',
  LATE_SERVICE: 'LATE_SERVICE',
  OTHER_ISSUE: 'OTHER_ISSUE',
} as const;
export type IssueCode = (typeof ISSUE_CODE)[keyof typeof ISSUE_CODE];

/** One open case per visit and group, so repeated reports of one incident stay together. */
export const INCIDENT_GROUP = {
  VEHICLE_DAMAGE: 'vehicleDamage',
  SERVICE_NOT_PERFORMED: 'serviceNotPerformed',
  GENERAL: 'general',
} as const;
export type IncidentGroup = (typeof INCIDENT_GROUP)[keyof typeof INCIDENT_GROUP];

export const CASE_SEVERITY = { CRITICAL: 'critical', HIGH: 'high', MEDIUM: 'medium' } as const;
export type CaseSeverity = (typeof CASE_SEVERITY)[keyof typeof CASE_SEVERITY];

export const CASE_STATUS = {
  OPEN: 'open',
  TRIAGED: 'triaged',
  ACTION_REQUIRED: 'actionRequired',
  IN_PROGRESS: 'inProgress',
  RESOLVED: 'resolved',
  CLOSED: 'closed',
  REOPENED: 'reopened',
} as const;
export type CaseStatus = (typeof CASE_STATUS)[keyof typeof CASE_STATUS];

export const EVENT_ORIGIN = { LIVE: 'live', REPLAY: 'replay', BACKFILL: 'backfill' } as const;

export const LOCALE = { ENGLISH: 'en-IN', MALAYALAM: 'ml-IN' } as const;
export type Locale = (typeof LOCALE)[keyof typeof LOCALE];

export const ENTITY = {
  ELIGIBILITY: 'ReviewEligibility',
  SUBJECT_REVIEW: 'SubjectReview',
  REVIEW: 'Review',
  REVIEW_REVISION: 'ReviewRevision',
  TEMPLATE: 'ReviewTemplate',
  TEMPLATE_DRAFT: 'ReviewTemplateDraft',
  TEMPLATE_VERSION: 'ReviewTemplateVersion',
  TEMPLATE_OWNER: 'ReviewTemplateScopeOwner',
  TEMPLATE_EFFECTIVE: 'ReviewTemplateEffective',
  POLICY_HEAD: 'ReviewPolicyHead',
  POLICY: 'ReviewPolicy',
  SUBJECT_CASE: 'SubjectQualityCase',
  CASE: 'QualityCase',
  CASE_ACTION: 'QualityCaseAction',
  AUDIT: 'ReviewAudit',
  IDEMPOTENCY: 'ReviewIdempotency',
  ISSUE_LIMIT: 'ServiceIssueDailyCount',
  OUTBOX: 'ReviewOutbox',
} as const;

export function incidentOf(code: IssueCode): { group: IncidentGroup; severity: CaseSeverity } {
  if (code === ISSUE_CODE.VEHICLE_DAMAGE) return { group: INCIDENT_GROUP.VEHICLE_DAMAGE, severity: CASE_SEVERITY.CRITICAL };
  if (code === ISSUE_CODE.SERVICE_NOT_PERFORMED) {
    return { group: INCIDENT_GROUP.SERVICE_NOT_PERFORMED, severity: CASE_SEVERITY.CRITICAL };
  }
  return { group: INCIDENT_GROUP.GENERAL, severity: CASE_SEVERITY.MEDIUM };
}
