import { BookingError } from '../errors';
import {
  PackageVisitAssignmentHistoryRecord,
  PackageVisitRecord,
  VISIT_ASSIGNMENT_EVENT,
  VISIT_ASSIGNMENT_STATUS,
  VisitAssignmentEvent,
} from '../types/package-visit.types';
import {
  currentAssignmentSnapshot,
} from './package-visit';

export interface SchedulingCrewMember {
  staffId: string;
  status: string;
  name?: string;
}

export interface SchedulingCrew {
  crewId: string;
  vendorId: string;
  name: string;
  vanLabel: string;
  status: string;
  staff: SchedulingCrewMember[];
}

export function activeStaff(crew: SchedulingCrew): SchedulingCrewMember[] {
  const seen = new Set<string>();
  return crew.staff.filter((member) => {
    if (member.status !== 'ACTIVE' || !member.staffId || seen.has(member.staffId)) return false;
    seen.add(member.staffId);
    return true;
  });
}

export function assertCrewAssignable(crew: SchedulingCrew): string[] {
  if (crew.status !== 'ACTIVE') {
    throw conflict('CREW_INACTIVE', 'This crew is not active');
  }
  const staffIds = activeStaff(crew).map((member) => member.staffId);
  if (staffIds.length === 0) {
    throw conflict('CREW_TOO_SMALL', 'A crew needs at least one active staff member');
  }
  return staffIds;
}

/** Builds the immutable assignment-history row for an assign / reassign / unassign. */
export function buildAssignmentHistoryEntry(input: {
  visit: PackageVisitRecord;
  next: PackageVisitRecord;
  eventId: string;
  event: VisitAssignmentEvent;
  actorId: string;
  now: string;
  scheduleId?: string;
}): PackageVisitAssignmentHistoryRecord {
  return {
    visitId: input.visit.visitId,
    planId: input.visit.planId,
    vendorId: input.visit.vendorId,
    eventId: input.eventId,
    event: input.event,
    at: input.now,
    by: input.actorId,
    from: currentAssignmentSnapshot(input.visit),
    to: currentAssignmentSnapshot(input.next),
    ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
  };
}

export function assignmentEventFor(
  previous: PackageVisitRecord,
  nextCrewId: string | null,
): VisitAssignmentEvent {
  const hadCrew = Boolean(previous.crewAssignment?.crewId);
  if (!nextCrewId) return VISIT_ASSIGNMENT_EVENT.UNASSIGNED;
  if (hadCrew && previous.crewAssignment!.crewId !== nextCrewId) {
    return VISIT_ASSIGNMENT_EVENT.REASSIGNED;
  }
  return VISIT_ASSIGNMENT_EVENT.ASSIGNED;
}

export function assignVisit(
  visit: PackageVisitRecord,
  crewId: string,
  actorId: string,
  now: string,
  staffIds: string[] = [],
): PackageVisitRecord {
  return {
    ...visit,
    assignmentStatus: VISIT_ASSIGNMENT_STATUS.ASSIGNED,
    crewAssignment: {
      crewId,
      assignedAt: now,
      assignedBy: actorId,
      assignedStaffIds: [...staffIds],
    },
    updatedAt: now,
    version: visit.version + 1,
  };
}

export function sameAssignment(visit: PackageVisitRecord, crewId: string): boolean {
  return visit.crewAssignment?.crewId === crewId;
}

function conflict(code: string, message: string, field?: string): BookingError {
  return new BookingError(code, message, code === 'CROSS_VENDOR_VISIT' ? 403 : 409, field, false);
}
