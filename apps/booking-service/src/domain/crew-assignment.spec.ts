import {
  assignmentEventFor,
  assignVisit,
  buildAssignmentHistoryEntry,
} from './crew-assignment';
import { PackageVisitRecord, VISIT_ASSIGNMENT_STATUS } from '../types/package-visit.types';

describe('crew assignment rules', () => {
  it('classifies assign / reassign / unassign history events and snapshots staff ids', () => {
    const base = {
      visitId: 'visit-1',
      planId: 'plan-1',
      customerId: 'customer-1',
      vendorId: 'vendor-1',
      communityId: 'community-1',
      visitWindowId: 'night',
      serviceId: 'exterior',
      serviceName: 'Exterior',
      sequence: 1,
      ordinal: 1,
      status: 'SCHEDULED',
      serviceDate: '2026-10-30',
      scheduleStartDate: '2026-10-30',
      scheduleEndDate: '2026-10-30',
      assignmentStatus: VISIT_ASSIGNMENT_STATUS.UNASSIGNED,
      durationMinutes: 20,
      scheduleHistory: [],
      entitlementConsumed: false,
      version: 1,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    } as PackageVisitRecord;

    const assigned = assignVisit(base, 'crew-1', 'owner-1', '2026-10-30T04:00:00.000Z', ['staff-1', 'staff-2']);
    expect(assignmentEventFor(base, 'crew-1')).toBe('ASSIGNED');
    expect(assigned.assignmentStatus).toBe('ASSIGNED');
    expect(assigned.crewAssignment?.assignedStaffIds).toEqual(['staff-1', 'staff-2']);
    expect(buildAssignmentHistoryEntry({
      visit: base,
      next: assigned,
      eventId: 'idem-1#visit-1',
      event: 'ASSIGNED',
      actorId: 'owner-1',
      now: '2026-10-30T04:00:00.000Z',
      scheduleId: 'SCH-1',
    })).toMatchObject({
      eventId: 'idem-1#visit-1',
      event: 'ASSIGNED',
      from: { status: 'UNASSIGNED', crewId: null },
      to: { status: 'ASSIGNED', crewId: 'crew-1', assignedStaffIds: ['staff-1', 'staff-2'] },
    });

    expect(assignmentEventFor(assigned, 'crew-2')).toBe('REASSIGNED');
    expect(assignmentEventFor(assigned, null)).toBe('UNASSIGNED');
  });
});
