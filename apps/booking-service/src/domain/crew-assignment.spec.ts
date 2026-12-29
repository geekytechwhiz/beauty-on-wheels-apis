import {
  assignmentConflicts,
  assignmentEventFor,
  buildAssignmentHistoryEntry,
  consensusInterval,
  parseAssignmentCommand,
  parseAssignmentRange,
  scheduleAndAssignVisit,
  travelWarningsFor,
  windowInterval,
  workloadFor,
} from './crew-assignment';
import { PackageVisitRecord, VISIT_ASSIGNMENT_STATUS } from '../types/package-visit.types';

const night = windowInterval({ visitWindowId: 'night', label: 'Night', startTime: '18:00', endTime: '21:00' }, 'night');
const morning = windowInterval({ visitWindowId: 'morning', label: 'Morning', startTime: '06:00', endTime: '09:00' }, 'morning');
const unknown = windowInterval({ visitWindowId: 'night', label: 'Night' }, 'night');

function slot(overrides: Partial<{
  date: string;
  scheduleStartDate: string;
  scheduleEndDate: string;
  communityId: string;
  visitWindowId: string;
  crewId: string;
  staffIds: string[];
  interval: ReturnType<typeof windowInterval>;
}> = {}) {
  const date = overrides.date ?? '2026-10-30';
  return {
    date,
    scheduleStartDate: overrides.scheduleStartDate ?? date,
    scheduleEndDate: overrides.scheduleEndDate ?? date,
    communityId: 'community-1',
    visitWindowId: 'night',
    crewId: 'crew-1',
    staffIds: ['staff-1', 'staff-2'],
    interval: night,
    ...overrides,
  };
}

describe('crew assignment rules', () => {
  it('requires a bounded visit list and a max seven-day range', () => {
    expect(parseAssignmentCommand({
      scheduleStartDate: '2026-10-30',
      scheduleEndDate: '2026-11-02',
      communityId: 'community-1',
      visitWindowId: 'night',
      crewId: 'crew-1',
      visitIds: ['visit-1', 'visit-2'],
    })).toMatchObject({ replaceExisting: false, scheduleStartDate: '2026-10-30' });
    expect(() => parseAssignmentCommand({
      scheduleStartDate: '2026-10-30',
      scheduleEndDate: '2026-11-02',
      communityId: 'community-1',
      visitWindowId: 'night',
      crewId: 'crew-1',
      visitIds: ['visit-1', 'visit-1'],
    })).toThrow(/unique/);
    expect(() => parseAssignmentCommand({
      scheduleStartDate: '2026-10-30',
      scheduleEndDate: '2026-11-10',
      communityId: 'community-1',
      visitWindowId: 'night',
      crewId: 'crew-1',
      visitIds: ['visit-1'],
    })).toThrow(/7 calendar days/);
  });

  it('accepts the partner assignment board range of fourteen days', () => {
    expect(parseAssignmentRange(
      { fromDate: '2026-12-29', toDate: '2027-01-11' },
      new Date('2026-12-29T04:00:00.000Z'),
    )).toEqual({ fromDate: '2026-12-29', toDate: '2027-01-11' });
  });

  it('uses the plan window and treats a missing snapshot as unknown', () => {
    expect(night).toMatchObject({ known: true, startMinute: 18 * 60, endMinute: 21 * 60 });
    expect(unknown.known).toBe(false);
    expect(consensusInterval([night, morning]).known).toBe(false);
  });

  it('rejects overlapping crews and shared active staff', () => {
    const crew = assignmentConflicts({
      target: slot(),
      others: [slot({ communityId: 'community-2' })],
    });
    expect(crew.map((item) => item.code)).toContain('CREW_WINDOW_OVERLAP');

    const staff = assignmentConflicts({
      target: slot({ crewId: 'crew-2', staffIds: ['staff-2', 'staff-3'] }),
      others: [slot()],
    });
    expect(staff).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'STAFF_WINDOW_OVERLAP', staffId: 'staff-2' }),
    ]));
  });

  it('allows the same crew to take more visits in the same window', () => {
    expect(assignmentConflicts({
      target: slot(),
      others: [slot()],
    })).toEqual([]);
  });

  it('does not treat separated windows as a crew conflict', () => {
    expect(assignmentConflicts({
      target: slot({ visitWindowId: 'morning', interval: morning, communityId: 'community-2' }),
      others: [slot()],
    })).toEqual([]);
  });

  it('fails closed when window times are missing', () => {
    const conflicts = assignmentConflicts({
      target: slot({ interval: unknown, communityId: 'community-2' }),
      others: [slot()],
    });
    expect(conflicts.map((item) => item.code)).toContain('WINDOW_TIMES_UNKNOWN');
  });

  it('sums known durations and refuses to invent a missing one', () => {
    const known = workloadFor([20, 20], night);
    expect(known).toMatchObject({
      durationKnown: true,
      estimatedMinutes: 40,
      availableMinutes: 180,
      utilizationPercent: 22,
      overloaded: false,
    });
    const heavy = workloadFor([100, 100], night);
    expect(heavy.overloaded).toBe(true);
    const missing = workloadFor([20, undefined], night);
    expect(missing.durationKnown).toBe(false);
    expect(missing.estimatedMinutes).toBeUndefined();
    expect(missing.overloaded).toBeUndefined();
    expect(missing.unknownDurationCount).toBe(1);
  });

  it('warns on a short community gap and does not invent a gap without times', () => {
    const verified = travelWarningsFor([
      slot({ interval: { known: true, allDay: false, startMinute: 18 * 60, endMinute: 21 * 60 } }),
      slot({
        communityId: 'community-2',
        visitWindowId: 'late',
        interval: { known: true, allDay: false, startMinute: 21 * 60 + 10, endMinute: 22 * 60 },
      }),
    ], 30);
    expect(verified).toEqual([
      expect.objectContaining({ verified: true, gapMinutes: 10, requiredMinutes: 30 }),
    ]);

    const unverified = travelWarningsFor([
      slot({ interval: unknown }),
      slot({ communityId: 'community-2', visitWindowId: 'morning', interval: morning }),
    ], 30);
    expect(unverified[0]).toMatchObject({ verified: false });
    expect(unverified[0].gapMinutes).toBeUndefined();
    expect(unverified[0].message).toMatch(/cannot be verified/);
  });

  it('does not warn when the crew stays in one community', () => {
    expect(travelWarningsFor([
      slot(),
      slot({ visitWindowId: 'late', interval: { known: true, allDay: false, startMinute: 21 * 60, endMinute: 22 * 60 } }),
    ], 30)).toEqual([]);
  });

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

    const assigned = scheduleAndAssignVisit({
      visit: base,
      command: {
        scheduleStartDate: '2026-10-30',
        scheduleEndDate: '2026-11-02',
        communityId: 'community-1',
        visitWindowId: 'night',
        crewId: 'crew-1',
        visitIds: ['visit-1'],
        replaceExisting: false,
      },
      scheduleId: 'SCH-1',
      actorId: 'owner-1',
      now: '2026-10-30T04:00:00.000Z',
      staffIds: ['staff-1', 'staff-2'],
    });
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
