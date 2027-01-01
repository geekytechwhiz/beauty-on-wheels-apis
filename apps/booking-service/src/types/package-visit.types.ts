import type { CapacityEngine } from '../configs/capacity-v2.config';
import type { VisitEntitlementStatus } from './plan-checkout.types';

/**
 * Package visit lifecycle (Booking SCREAMING_SNAKE convention, matching plans/bookings).
 *
 * UNSCHEDULED → SCHEDULED → IN_PROGRESS → COMPLETED
 * UNSCHEDULED | SCHEDULED | BLOCKED → CANCELLED
 * SCHEDULED → MISSED (vendor/policy mark when visit window elapsed unused)
 * SCHEDULED ↔ BLOCKED (manager sets or clears an operational block; reason required to block)
 * SCHEDULED → UNSCHEDULED is not allowed; use reschedule to change the slot.
 * BLOCKED is a persisted status. It is not inferred from crew assignment or issue rows.
 */
export const PACKAGE_VISIT_STATUS = {
  UNSCHEDULED: 'UNSCHEDULED',
  SCHEDULED: 'SCHEDULED',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  MISSED: 'MISSED',
  BLOCKED: 'BLOCKED',
} as const;

export type PackageVisitStatus =
  (typeof PACKAGE_VISIT_STATUS)[keyof typeof PACKAGE_VISIT_STATUS];

/** Plan-level scheduling summary for multi-visit confirmation. */
export const PACKAGE_SCHEDULE_STATE = {
  NONE: 'NONE',
  IN_PROGRESS: 'IN_PROGRESS',
  PARTIAL: 'PARTIAL',
  COMPLETE: 'COMPLETE',
} as const;

export type PackageScheduleState =
  (typeof PACKAGE_SCHEDULE_STATE)[keyof typeof PACKAGE_SCHEDULE_STATE];

/**
 * Exact civil-day slot (legacy one-time / Availability-backed package scheduling).
 * Community range commitments use scheduleStartDate/scheduleEndDate on the visit
 * instead — they do not invent an arrival time or branch slot.
 */
export interface PackageVisitSchedule {
  date: string;
  startTime: string;
  endTime?: string;
  timezone: string;
  branchId: string;
  slotId?: string;
  allocationId?: string;
  durationMinutes: number;
}

/** Snapshot written to scheduleHistory for exact and range commitments. */
export interface PackageVisitScheduleSnapshot {
  date?: string;
  startTime?: string;
  endTime?: string;
  timezone?: string;
  branchId?: string;
  slotId?: string;
  allocationId?: string;
  durationMinutes?: number;
  scheduleStartDate?: string;
  scheduleEndDate?: string;
  visitWindowId?: string;
  crewId?: string;
  scheduleId?: string;
}

export interface PackageVisitScheduleHistoryEntry {
  at: string;
  action: 'scheduled' | 'rescheduled' | 'released' | 'cancelled' | 'blocked' | 'unblocked';
  by: string;
  from?: PackageVisitScheduleSnapshot;
  to?: PackageVisitScheduleSnapshot;
  reason?: string;
}

/**
 * Current crew assignment status on a visit.
 * Lifecycle `status` (SCHEDULED, …) is separate — assigning a crew does not change it.
 */
export const VISIT_ASSIGNMENT_STATUS = {
  UNASSIGNED: 'UNASSIGNED',
  ASSIGNED: 'ASSIGNED',
} as const;

export type VisitAssignmentStatus =
  (typeof VISIT_ASSIGNMENT_STATUS)[keyof typeof VISIT_ASSIGNMENT_STATUS];

/**
 * Crew assigned to this scheduled visit.
 * Staff IDs may be snapshotted at assignment time; Vendor Service remains source of truth
 * for mutable crew/staff details.
 */
export interface PackageVisitCrewAssignment {
  crewId: string;
  assignedAt: string;
  assignedBy: string;
  /** Active staff IDs on the crew at assignment time. Absent on legacy rows. */
  assignedStaffIds?: string[];
}

/** One team member's place on a visit. A visit has `requiredWorkers` places. */
export interface PackageVisitClaim {
  staffId: string;
  claimedAt: string;
  /** A place taken before the visit starts is given back at this time. Absent once the visit has started. */
  expiresAt?: string;
}

/** Immutable assignment-history event kinds. */
export const VISIT_ASSIGNMENT_EVENT = {
  INITIALIZED: 'INITIALIZED',
  ASSIGNED: 'ASSIGNED',
  REASSIGNED: 'REASSIGNED',
  UNASSIGNED: 'UNASSIGNED',
  /** A team member took a place on a visit from the shared team queue. */
  CLAIMED: 'CLAIMED',
  /** A team member gave the place back before starting. */
  RELEASED: 'RELEASED',
  /** A further team member joined a started visit that needs several workers. */
  JOINED: 'JOINED',
} as const;

export type VisitAssignmentEvent =
  (typeof VISIT_ASSIGNMENT_EVENT)[keyof typeof VISIT_ASSIGNMENT_EVENT];

/** Snapshot of assignment state written into history rows. */
export interface VisitAssignmentSnapshot {
  status: VisitAssignmentStatus;
  crewId: string | null;
  assignedStaffIds: string[];
  assignedAt?: string | null;
  assignedBy?: string | null;
}

/**
 * Append-only assignment history item (same table, PK VISIT#{visitId}).
 * eventId is stable for idempotency (e.g. INITIALIZED, or the HTTP Idempotency-Key).
 */
export interface PackageVisitAssignmentHistoryRecord {
  visitId: string;
  planId: string;
  vendorId: string;
  eventId: string;
  event: VisitAssignmentEvent;
  at: string;
  by: string;
  from?: VisitAssignmentSnapshot;
  to: VisitAssignmentSnapshot;
  /** Optional correlation with a bulk schedule action. */
  scheduleId?: string;
}

export interface PackageVisitAssignmentHistoryDdbItem extends PackageVisitAssignmentHistoryRecord {
  PK: string;
  SK: string;
  entityType: 'PackageVisitAssignmentHistory';
}

/**
 * Visit-window clock copied from the plan when both bounds were stored.
 * Absent when the plan has only a label. Slot reservation times stay on `schedule`.
 */
export interface PackageVisitWindowSnapshot {
  visitWindowId: string;
  startTime?: string;
  endTime?: string;
  timezone?: string;
  allDay?: boolean;
}

/** Review state of the evidence submitted when a visit was completed. */
export const VISIT_VALIDATION_STATUS = {
  PENDING_REVIEW: 'PENDING_REVIEW',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;

export type VisitValidationStatus =
  (typeof VISIT_VALIDATION_STATUS)[keyof typeof VISIT_VALIDATION_STATUS];

export interface VisitChecklistItem {
  itemId: string;
  label: string;
  done: true;
}

/**
 * Evidence submitted on completion. Binary files live in S3 and are referenced
 * by object key only. Nothing here is a URL or file content.
 */
export interface VisitCompletionEvidence {
  checklist: VisitChecklistItem[];
  evidenceKeys: string[];
  /** Metadata is persisted with the completion, never in public object metadata. */
  photos?: Array<{
    objectKey: string;
    angle: 'FRONT' | 'REAR' | 'DASHBOARD' | 'WHEELS';
    phase: 'BEFORE' | 'AFTER';
    caption?: string;
    capturedAt: string;
  }>;
  submittedAt: string;
  submittedBy: { staffId: string; userId?: string };
}

export interface PackageVisitRecord {
  visitId: string;
  planId: string;
  customerId: string;
  vendorId: string;
  /** Copied from the parent plan. Missing on visits materialized before the operational snapshot. */
  communityId?: string;
  visitWindowId?: string;
  visitWindowName?: string;
  /** Authoritative window clock. Not inferred from visitWindowName or schedule.startTime. */
  visitWindowSnapshot?: PackageVisitWindowSnapshot;
  vehicleId?: string;
  vehicleType?: string;
  /** Uppercase registration used for vendor search. */
  registrationNumber?: string;
  vehicleDisplayName?: string;
  /** Copied from the plan location. Only the bay label; no address lines are snapshotted. */
  parkingBay?: string;
  /** Stable catalog entitlement id (serviceKey or slug). */
  serviceId: string;
  serviceName: string;
  /** 1-based index among visits for this serviceId within the plan. */
  sequence: number;
  /** Global 1-based index among all visits on the plan. */
  ordinal: number;
  status: PackageVisitStatus;
  durationMinutes: number;
  /**
   * Civil service date for this occurrence (community IANA timezone).
   * Never derived from createdAt. Absent on visits materialized before dated creation.
   */
  serviceDate?: string;
  schedule?: PackageVisitSchedule;
  /**
   * Shared id for visits scheduled together in one manager bulk action.
   * Absent on exact-slot schedules that never went through bulk range assign.
   */
  scheduleId?: string;
  /**
   * Inclusive community commitment window. Distinct from createdAt and from
   * exact `schedule.date` when that field is used for Availability slots.
   */
  scheduleStartDate?: string;
  scheduleEndDate?: string;
  scheduleHistory: PackageVisitScheduleHistoryEntry[];
  /**
   * Explicit current assignment status. Legacy rows without this field are treated as
   * ASSIGNED when crewAssignment is present, otherwise UNASSIGNED.
   */
  assignmentStatus?: VisitAssignmentStatus;
  /** Present only while this visit is assigned to a vendor crew. Cleared on cancel and reschedule. */
  crewAssignment?: PackageVisitCrewAssignment;
  /** Workers one visit needs at the same time. Absent means one. */
  requiredWorkers?: number;
  /** Team members who took the visit from the shared queue. Cleared when the crew or date changes. */
  claims?: PackageVisitClaim[];
  /** When true, remainingVisits / entitlement accounting already applied. */
  entitlementConsumed: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  completedBy?: string;
  startedAt?: string;
  startedBy?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  cancelReason?: string;
  missedAt?: string;
  /** Set when status becomes BLOCKED. Cleared on unblock. */
  blockedAt?: string;
  blockedBy?: string;
  /** Required when blocking. Cleared on unblock. */
  blockReason?: string;
  /** Set when the visit is completed. Absent on visits completed before evidence was required. */
  completionEvidence?: VisitCompletionEvidence;
  /** PENDING_REVIEW until an admin decides. Absent on legacy completed visits. */
  validationStatus?: VisitValidationStatus;
  /** False until an admin APPROVES the completion. Never set by the vendor. */
  payoutEligible?: boolean;
  /**
   * Agreed vendor rate for settlement. Reserved: Booking has no commitment
   * lookup yet, so this is never populated by the completion path.
   */
  agreedVendorRateMinor?: number;
  reviewedAt?: string;
  reviewedBy?: string;
  /** Internal admin note. Never returned in visit responses. */
  reviewNote?: string;
  /** V2 capacity provenance. Absent on legacy visits. */
  capacityEngine?: CapacityEngine;
  manifestId?: string;
  occurrenceId?: string;
  allocationLineId?: string;
  reservationId?: string;
  billingCycle?: number;
  /** V2: schedule revision that planned this visit, and the day it was first planned for. Rescheduling changes neither. */
  planScheduleId?: string;
  scheduleVersion?: number;
  originalOccurrenceDate?: string;
  /** V2: only `paid` visits may start or complete. */
  entitlementStatus?: VisitEntitlementStatus;
  /** V2: crew whose minutes Availability sold for this visit. */
  allocatedCrewId?: string;
  capacityPoolId?: string;
  /**
   * Fence written by an allocation transfer before it touches Availability.
   * While present, start/complete/miss/assign/reschedule are refused.
   */
  pendingTransfer?: { operationId: string; startedAt: string };
  /** Set when status becomes MISSED through the staff route. */
  missedBy?: string;
  missedReason?: MissedVisitReason;
  missedNotes?: string;
  /** Object keys issued by the evidence upload-url route for this visit. */
  missedEvidenceKeys?: string[];
}

/** Why a crew could not deliver a visit. camelCase values per the platform wire format. */
export const MISSED_VISIT_REASON = {
  CUSTOMER_UNAVAILABLE: 'customerUnavailable',
  VEHICLE_NOT_FOUND: 'vehicleNotFound',
  ACCESS_DENIED: 'accessDenied',
  WEATHER: 'weather',
  CREW_UNAVAILABLE: 'crewUnavailable',
  OTHER: 'other',
} as const;
export type MissedVisitReason = (typeof MISSED_VISIT_REASON)[keyof typeof MISSED_VISIT_REASON];

/**
 * Customer and plan visit responses do not expose crew assignment, the internal
 * admin review note, or the settlement rate.
 */
export type PackageVisitResponse = Omit<
  PackageVisitRecord,
  'customerId' | 'version' | 'crewAssignment' | 'claims' | 'reviewNote' | 'agreedVendorRateMinor'
> & {
  /** Whether the visit is paid for, separate from its status. V2 visits only. */
  paymentEligibility?: PaymentEligibility;
  /** Days the wash can move to. Only with `include=rescheduleOptions` on a single-visit read. */
  rescheduleOptions?: Array<{ date: string; startTime?: string; endTime?: string; timezone: string }>;
};

export const PAYMENT_ELIGIBILITY = {
  COVERED: 'covered',
  /** Its billing cycle is reserved and not paid yet. */
  PENDING_RENEWAL: 'pendingRenewal',
  /** Its day has come and the cycle is still not paid; it cannot be started. */
  PAYMENT_REQUIRED: 'paymentRequired',
  /** Its capacity was given back. */
  RELEASED: 'released',
} as const;
export type PaymentEligibility = (typeof PAYMENT_ELIGIBILITY)[keyof typeof PAYMENT_ELIGIBILITY];

/** A later wash of the schedule that has no visit record yet. It cannot be opened, moved or started. */
export interface ProjectedOccurrence {
  projected: true;
  occurrenceId: string;
  serviceId: string;
  serviceName: string;
  serviceDate: string;
  durationMinutes: number;
  billingCycle: number;
  paymentEligibility: PaymentEligibility;
}

export interface CustomerPackageVisitResponse extends PackageVisitResponse {
  assignedWasher: { staffId: string; displayName: string; verified: boolean } | null;
}

export interface PackageVisitDdbItem extends PackageVisitRecord {
  PK: string;
  SK: string;
  GSI1PK: string;
  GSI1SK: string;
  GSI2PK: string;
  GSI2SK: string;
  GSI3PK?: string;
  GSI3SK?: string;
  /** Dated operations schedule. Absent on unscheduled visits. */
  GSI4PK?: string;
  GSI4SK?: string;
  entityType: 'PackageVisit';
}

export interface PackageVisitProgress {
  totalVisits: number;
  remainingVisits: number;
  completedVisits: number;
  cancelledVisits: number;
  missedVisits: number;
  scheduledVisits: number;
  unscheduledVisits: number;
  inProgressVisits: number;
  blockedVisits: number;
  byService: Array<{
    serviceId: string;
    total: number;
    remaining: number;
    completed: number;
  }>;
  scheduleState: PackageScheduleState;
}

export interface PackageVisitListPage {
  items: PackageVisitResponse[];
  /** Only with `includeProjected=true`, on the last page. */
  projected?: ProjectedOccurrence[];
  nextCursor?: string;
  hasMore: boolean;
}
