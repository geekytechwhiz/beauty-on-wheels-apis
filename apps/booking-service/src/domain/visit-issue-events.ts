import {
  VISIT_ISSUE_REPORTED_EVENT_TYPE,
  VISIT_ISSUE_UPDATED_EVENT_TYPE,
  type VisitIssueReportedPayload,
  type VisitIssueUpdatedPayload,
} from '@api-hub/event-platform';

import { lifecycleEventsEnabled } from '../configs/visit-review.config';
import type { PackageVisitRecord } from '../types/package-visit.types';
import type { IssueActorRole, IssueHistoryAction, VendorIssueRecord, VendorIssueType } from '../types/vendor-issue.types';

const OUTBOX_CLEANUP_SECONDS = 30 * 24 * 60 * 60;

export type VisitIssueOutboxItem = {
  PK: string;
  SK: string;
  entityType: 'VisitIssueOutbox';
  eventId: string;
  idempotencyKey: string;
  correlationId: string;
  createdAt: string;
  expiresAt: number;
} & (
  | { change: 'reported'; payload: VisitIssueReportedPayload }
  | { change: 'updated'; payload: VisitIssueUpdatedPayload }
);

const ISSUE_TYPE: Record<VendorIssueType, VisitIssueReportedPayload['issueType']> = {
  ACCESS_PROBLEM: 'accessProblem',
  CUSTOMER_UNAVAILABLE: 'customerUnavailable',
  EQUIPMENT_PROBLEM: 'equipmentProblem',
  SAFETY_CONCERN: 'safetyConcern',
  VEHICLE_DAMAGE: 'vehicleDamage',
  CAPACITY_SHORTFALL: 'capacityShortfall',
  PAYMENT_QUERY: 'paymentQuery',
  OTHER: 'other',
};

const REPORTER_ROLE: Record<IssueActorRole, VisitIssueReportedPayload['reporterRole']> = {
  VENDOR_OWNER: 'vendorOwner',
  CREW: 'crew',
  ADMIN: 'admin',
};

const CHANGE: Partial<Record<IssueHistoryAction, VisitIssueUpdatedPayload['change']>> = {
  TRIAGED: 'triaged',
  ASSIGNED: 'assigned',
  ACTION_REQUESTED: 'actionRequested',
  RESOLVED: 'resolved',
};

type IssueVisit = Pick<PackageVisitRecord, 'planId' | 'customerId'> | null | undefined;

function envelope(eventType: string, issue: VendorIssueRecord) {
  const key = `${eventType}:${issue.issueId}:${issue.version}`;
  return {
    PK: `VENDOR_ISSUE#${issue.vendorId}`,
    // Not under `ISSUE#`, so issue lists never return it.
    SK: `OUTBOX#${issue.issueId}#${issue.version}`,
    entityType: 'VisitIssueOutbox' as const,
    eventId: key,
    idempotencyKey: key,
    correlationId: `issue-${issue.issueId}`,
    createdAt: issue.updatedAt,
    expiresAt: Math.floor(Date.parse(issue.updatedAt) / 1000) + OUTBOX_CLEANUP_SECONDS,
  };
}

function facts(issue: VendorIssueRecord, visit: IssueVisit) {
  return {
    issueId: issue.issueId,
    vendorId: issue.vendorId,
    ...(issue.visitId ? { visitId: issue.visitId } : {}),
    ...(visit ? { planId: visit.planId, customerId: visit.customerId } : {}),
    issueType: ISSUE_TYPE[issue.type],
    reporterUserId: issue.createdBy.userId,
    reporterRole: REPORTER_ROLE[issue.createdBy.role],
    aggregateVersion: issue.version,
    occurredAt: issue.updatedAt,
  };
}

/** The description is never copied out; whoever may read the issue reads it from Booking. */
export function issueReportedOutbox(issue: VendorIssueRecord, visit: IssueVisit): VisitIssueOutboxItem[] {
  if (!lifecycleEventsEnabled()) return [];
  return [{
    ...envelope(VISIT_ISSUE_REPORTED_EVENT_TYPE, issue),
    change: 'reported',
    payload: { ...facts(issue, visit), blocksVisit: issue.blocksVisit === true },
  }];
}

export function issueUpdatedOutbox(issue: VendorIssueRecord, visit: IssueVisit): VisitIssueOutboxItem[] {
  const last = issue.history[issue.history.length - 1];
  const change = last && CHANGE[last.action];
  if (!lifecycleEventsEnabled() || !change) return [];
  return [{
    ...envelope(VISIT_ISSUE_UPDATED_EVENT_TYPE, issue),
    change: 'updated',
    payload: { ...facts(issue, visit), change },
  }];
}
