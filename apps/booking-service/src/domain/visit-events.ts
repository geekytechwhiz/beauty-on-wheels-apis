import {
  PACKAGE_VISIT_COMPLETED_EVENT_TYPE,
  PACKAGE_VISIT_CANCELLED_EVENT_TYPE,
  PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_TYPE,
  PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE,
  PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE,
  PACKAGE_VISIT_STARTED_EVENT_TYPE,
  type PackageVisitCancelledPayload,
  type PackageVisitCompletedPayload,
  type PackageVisitCompletionReviewedPayload,
  type PackageVisitCrewAssignmentChangedPayload,
  type PackageVisitRescheduledPayload,
  type PackageVisitStartedPayload,
} from '@api-hub/event-platform';

import { lifecycleEventsEnabled } from '../configs/visit-review.config';
import { PACKAGE_VISIT_STATUS, VISIT_VALIDATION_STATUS, type PackageVisitRecord } from '../types/package-visit.types';

const OUTBOX_CLEANUP_SECONDS = 30 * 24 * 60 * 60;

export type PackageVisitOutboxItem = {
  PK: string;
  SK: string;
  entityType: 'PackageVisitOutbox';
  eventId: string;
  idempotencyKey: string;
  correlationId: string;
  createdAt: string;
  expiresAt: number;
} & (
  | { change: 'completed'; payload: PackageVisitCompletedPayload }
  | { change: 'completionReviewed'; payload: PackageVisitCompletionReviewedPayload }
  | { change: 'started'; payload: PackageVisitStartedPayload }
  | { change: 'rescheduled'; payload: PackageVisitRescheduledPayload }
  | { change: 'cancelled'; payload: PackageVisitCancelledPayload }
  | { change: 'crewAssignmentChanged'; payload: PackageVisitCrewAssignmentChangedPayload }
);

function envelope(eventType: string, visit: PackageVisitRecord) {
  const key = `${eventType}:${visit.visitId}:${visit.version}`;
  return {
    PK: `VISIT#${visit.visitId}`,
    entityType: 'PackageVisitOutbox' as const,
    eventId: key,
    idempotencyKey: key,
    correlationId: `visit-${visit.visitId}`,
    createdAt: visit.updatedAt,
    expiresAt: Math.floor(Date.parse(visit.updatedAt) / 1000) + OUTBOX_CLEANUP_SECONDS,
  };
}

function identity(visit: PackageVisitRecord) {
  return {
    visitId: visit.visitId,
    planId: visit.planId,
    customerId: visit.customerId,
    vendorId: visit.vendorId,
    aggregateVersion: visit.version,
  };
}

/** `visit` is the record as it will be stored, so its version is the version after the change. */
export function visitCompletedOutbox(visit: PackageVisitRecord & { completedAt: string }): PackageVisitOutboxItem {
  return {
    ...envelope(PACKAGE_VISIT_COMPLETED_EVENT_TYPE, visit),
    SK: `OUTBOX#COMPLETED#${visit.version}`,
    change: 'completed',
    payload: { ...identity(visit), completedAt: visit.completedAt },
  };
}

export function visitCompletionReviewedOutbox(visit: PackageVisitRecord): PackageVisitOutboxItem {
  return {
    ...envelope(PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_TYPE, visit),
    SK: `OUTBOX#COMPLETION_REVIEWED#${visit.version}`,
    change: 'completionReviewed',
    payload: {
      ...identity(visit),
      decision: visit.validationStatus === VISIT_VALIDATION_STATUS.APPROVED ? 'approved' : 'rejected',
      reviewedAt: visit.reviewedAt ?? visit.updatedAt,
    },
  };
}

export interface VisitChangeContext {
  /** Who set the crew. `automatic` is the default-crew rule. */
  crewCause?: PackageVisitCrewAssignmentChangedPayload['cause'];
  /** Shared by visits changed in one action. Defaults to this change alone. */
  changeGroupId?: string;
  cancelledBy?: PackageVisitCancelledPayload['requestedBy'];
}

/** The day the visit is committed to, as the crew and customer see it. */
function committedDate(visit: PackageVisitRecord): string | undefined {
  return visit.schedule?.date ?? visit.scheduleStartDate ?? visit.serviceDate;
}

function committedStart(visit: PackageVisitRecord): string {
  return [committedDate(visit), visit.schedule?.startTime, visit.visitWindowId].join('|');
}

/**
 * Events for one saved change, worked out from the record before and after it. Written in the
 * same transaction as the visit. Generated and plan-level writes do not call this: activation
 * and cancellation of a plan have their own events.
 */
export function visitLifecycleOutbox(
  previous: PackageVisitRecord,
  next: PackageVisitRecord,
  context: VisitChangeContext = {},
): PackageVisitOutboxItem[] {
  if (!lifecycleEventsEnabled()) return [];
  const base = { ...identity(next), occurredAt: next.updatedAt };
  const previousCrewId = previous.crewAssignment?.crewId;
  const crewId = next.crewAssignment?.crewId;
  const previousServiceDate = committedDate(previous);
  const serviceDate = committedDate(next);
  const crews = { ...(previousCrewId ? { previousCrewId } : {}), ...(crewId ? { crewId } : {}) };

  if (next.status === PACKAGE_VISIT_STATUS.IN_PROGRESS && previous.status !== next.status) {
    return [{
      ...envelope(PACKAGE_VISIT_STARTED_EVENT_TYPE, next),
      SK: `OUTBOX#STARTED#${next.version}`,
      change: 'started',
      payload: base,
    }];
  }
  if (next.status === PACKAGE_VISIT_STATUS.CANCELLED && previous.status !== next.status) {
    return [{
      ...envelope(PACKAGE_VISIT_CANCELLED_EVENT_TYPE, next),
      SK: `OUTBOX#CANCELLED#${next.version}`,
      change: 'cancelled',
      payload: {
        ...base,
        requestedBy: context.cancelledBy ?? 'vendor',
        ...(previousServiceDate ? { previousServiceDate } : {}),
        ...(previousCrewId ? { previousCrewId } : {}),
      },
    }];
  }
  if (next.status !== PACKAGE_VISIT_STATUS.SCHEDULED) return [];

  const items: PackageVisitOutboxItem[] = [];
  const moved = previous.status === PACKAGE_VISIT_STATUS.SCHEDULED && committedStart(previous) !== committedStart(next);
  if (moved && previousServiceDate && serviceDate) {
    items.push({
      ...envelope(PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE, next),
      SK: `OUTBOX#RESCHEDULED#${next.version}`,
      change: 'rescheduled',
      payload: { ...base, previousServiceDate, serviceDate, ...crews },
    });
  }
  if (previousCrewId !== crewId) {
    const row = envelope(PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE, next);
    items.push({
      ...row,
      SK: `OUTBOX#CREW_CHANGED#${next.version}`,
      change: 'crewAssignmentChanged',
      payload: {
        ...base,
        cause: context.crewCause ?? 'manager',
        changeGroupId: context.changeGroupId ?? row.eventId,
        ...(serviceDate ? { serviceDate } : {}),
        ...crews,
      },
    });
  }
  return items;
}
