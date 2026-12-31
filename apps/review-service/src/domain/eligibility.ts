import { ATTRIBUTION_STATUS, COMPLETION_CHECK, ELIGIBILITY_STATE, type EligibilityState } from './constants';
import type { EligibilityRecord, ExecutionSnapshot, PolicyValues, VisitFacts } from './models';

const HOUR_MS = 60 * 60 * 1000;

/** Booking statuses pass through in Booking's own spelling. */
export const VISIT_STATUS = { COMPLETED: 'COMPLETED', SCHEDULED: 'SCHEDULED', UNSCHEDULED: 'UNSCHEDULED' } as const;

export function addHours(iso: string, hours: number): string {
  return new Date(Date.parse(iso) + hours * HOUR_MS).toISOString();
}

export function serviceCode(value: string): string {
  return value.trim().toLowerCase();
}

export function isCompletionDisputed(facts: Pick<VisitFacts, 'validationStatus'>): boolean {
  return facts.validationStatus === COMPLETION_CHECK.REJECTED;
}

/** A completed, paid visit. Pending completion review still counts; the completion is not called verified. */
export function isReviewable(facts: VisitFacts): facts is VisitFacts & { completedAt: string } {
  return facts.status === VISIT_STATUS.COMPLETED && facts.paid && Boolean(facts.completedAt);
}

export function toExecutionSnapshot(facts: VisitFacts & { completedAt: string }): ExecutionSnapshot {
  const attributionStatus = !facts.crewId
    ? ATTRIBUTION_STATUS.UNKNOWN
    : facts.actualStaffIds.length > 0
      ? ATTRIBUTION_STATUS.KNOWN
      : ATTRIBUTION_STATUS.PARTIAL;
  return {
    planId: facts.planId,
    visitId: facts.visitId,
    vendorId: facts.vendorId,
    crewId: facts.crewId,
    actualStaffIds: facts.actualStaffIds,
    attributionStatus,
    packageId: facts.packageId,
    offeringId: facts.offeringId,
    categoryId: facts.categoryId,
    deliveredServiceCodes: [serviceCode(facts.serviceId)],
    serviceLabel: facts.serviceName,
    communityId: facts.communityId,
    vehicleId: facts.vehicleId,
    vehicleLabel: facts.vehicleLabel,
    visitWindowId: facts.visitWindowId,
    visitWindowLabel: facts.visitWindowLabel,
    serviceLocalDate: facts.serviceLocalDate,
    serviceTimezone: facts.serviceTimezone,
    completedAt: new Date(facts.completedAt).toISOString(),
  };
}

export function storedState(facts: VisitFacts, reviewId?: string): EligibilityRecord['state'] {
  if (reviewId || facts.bookingReviewId) return ELIGIBILITY_STATE.REVIEWED;
  if (isCompletionDisputed(facts) || facts.status !== VISIT_STATUS.COMPLETED) return ELIGIBILITY_STATE.REVOKED;
  return ELIGIBILITY_STATE.ELIGIBLE;
}

/** The deadline itself is already too late. */
export function effectiveState(record: Pick<EligibilityRecord, 'state' | 'expiresAt'> | null, now: Date): EligibilityState {
  if (!record) return ELIGIBILITY_STATE.INELIGIBLE;
  if (record.state === ELIGIBILITY_STATE.ELIGIBLE && now.getTime() >= Date.parse(record.expiresAt)) {
    return ELIGIBILITY_STATE.EXPIRED;
  }
  return record.state;
}

/** Editing ends after the edit window, and never later than the review deadline. */
export function editDeadline(createdAt: string, expiresAt: string, policy: Pick<PolicyValues, 'editWindowHours'>): string {
  const byWindow = addHours(createdAt, policy.editWindowHours);
  return byWindow < expiresAt ? byWindow : expiresAt;
}

function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * A problem can be reported for any visit that happened or should have: also missed, cancelled
 * and in progress. A planned visit counts from its service date on.
 */
export function canReportIssue(facts: Pick<VisitFacts, 'status' | 'serviceLocalDate' | 'serviceTimezone'>, now: Date): boolean {
  if (facts.status === VISIT_STATUS.UNSCHEDULED) return false;
  if (facts.status !== VISIT_STATUS.SCHEDULED) return true;
  return Boolean(facts.serviceLocalDate && facts.serviceLocalDate <= localDate(now, facts.serviceTimezone));
}
