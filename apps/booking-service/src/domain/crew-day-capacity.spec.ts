import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import type { PackageVisitRecord } from '../types/package-visit.types';
import type { SchedulingCrew } from './crew-assignment';
import { DEFAULT_CREW_ACTOR, assignDefaultCrews, crewDayCapacities } from './crew-day-capacity';

const DATE = '2026-12-29'; // Tuesday
const NOW = '2026-12-28T10:00:00.000Z';

function supply(overrides: Partial<Omit<VendorCommitmentSupply, 'legacy'>> & { quantity?: number; hours?: [string, string] } = {}): VendorCommitmentSupply {
  const { quantity = 2, hours: [startTime, endTime] = ['07:00', '12:00'], ...rest } = overrides;
  return {
    commitmentId: 'cmt-1', commitmentVersion: 1, schemaVersion: 2, vendorId: 'vendor-1', communityId: 'community-1', proposalId: 'p', capacityPoolId: 'pool',
    status: 'ACTIVE', salesBlocked: false, capacityUnit: 'crewMinutes', timezone: 'Asia/Kolkata', effectiveFrom: '2026-12-01', effectiveTo: '2027-01-31',
    crewIds: ['crew-1'], workingDays: ['TUESDAY', 'WEDNESDAY'], workingIntervals: [{ startTime, endTime }], breakIntervals: [], crewSchedules: [], exceptions: [],
    primaryOfferingId: 'offering-1', supportedOfferingIds: ['offering-1'], operationalBufferPercent: 0,
    capacitySummary: {} as VendorCommitmentSupply['capacitySummary'],
    legacy: { quantity, dailyWindow: { startTime, endTime }, daysOfWeek: [] },
    ...rest,
  };
}

function visit(ordinal: number, overrides: Partial<PackageVisitRecord> = {}): PackageVisitRecord {
  return {
    visitId: `visit-${ordinal}`, planId: 'plan-1', customerId: 'c', vendorId: 'vendor-1', communityId: 'community-1', serviceId: 'wash', serviceName: 'Wash',
    sequence: ordinal, ordinal, status: 'SCHEDULED', serviceDate: DATE, scheduleStartDate: DATE, scheduleEndDate: DATE, assignmentStatus: 'UNASSIGNED',
    visitWindowId: 'morning', visitWindowSnapshot: { visitWindowId: 'morning', startTime: '08:00', endTime: '11:00' },
    durationMinutes: 30, scheduleHistory: [], entitlementConsumed: false, version: 1, createdAt: NOW, updatedAt: NOW, ...overrides,
  };
}

const evening = { visitWindowId: 'evening', visitWindowSnapshot: { visitWindowId: 'evening', startTime: '17:00', endTime: '20:00' } };
const onCrew = (crewId: string) => ({ planId: 'other', crewAssignment: { crewId, assignedAt: NOW, assignedBy: 'manager' }, assignmentStatus: 'ASSIGNED' as const });
const crew = (crewId: string, status = 'ACTIVE'): SchedulingCrew => ({ crewId, vendorId: 'vendor-1', name: crewId, vanLabel: '', status, staff: [{ staffId: `${crewId}-staff`, status: 'ACTIVE' }] });
const crews = [crew('crew-1'), crew('crew-2')];

function assign(visits: PackageVisitRecord[], supplies: VendorCommitmentSupply[], extra: Partial<Parameters<typeof assignDefaultCrews>[0]> = {}) {
  return assignDefaultCrews({ visits, supplies, crews, booked: new Map(), offeringId: 'offering-1', now: NOW, ...extra });
}
const crewIds = (visits: PackageVisitRecord[]) => visits.map((item) => item.crewAssignment?.crewId ?? null);

describe('assignDefaultCrews', () => {
  it('fills the committed crew up to its visits per day and leaves the rest for the manager', () => {
    const result = assign([visit(1), visit(2), visit(3)], [supply()], { booked: new Map([[DATE, [visit(9, onCrew('crew-1'))]]]) });
    expect(crewIds(result)).toEqual(['crew-1', null, null]);
    expect(result[0]).toMatchObject({ version: 1, assignmentStatus: 'ASSIGNED', crewAssignment: { assignedBy: DEFAULT_CREW_ACTOR, assignedStaffIds: ['crew-1-staff'] } });
    expect(result[1]).toMatchObject({ assignmentStatus: 'UNASSIGNED' });
  });

  it('gives 100 cars a day to the committed crew and stops at the 101st', () => {
    const result = assign(Array.from({ length: 101 }, (_, index) => visit(index + 1)), [supply({ quantity: 100 })]);
    expect(result.filter((item) => item.crewAssignment?.crewId === 'crew-1')).toHaveLength(100);
    expect(result[100].crewAssignment).toBeUndefined();
  });

  it('sends each visit window to the crew committed to those hours', () => {
    const supplies = [supply(), supply({ commitmentId: 'cmt-2', crewIds: ['crew-2'], hours: ['16:00', '21:00'] })];
    expect(crewIds(assign([visit(1), visit(2, evening)], supplies))).toEqual(['crew-1', 'crew-2']);
  });

  it('keeps separate morning and evening limits for the same crew', () => {
    const supplies = [supply({ quantity: 1 }), supply({ commitmentId: 'cmt-2', quantity: 1, hours: ['16:00', '21:00'] })];
    expect(crewIds(assign([visit(1), visit(2), visit(3, evening)], supplies))).toEqual(['crew-1', null, 'crew-1']);
  });

  it.each([
    ['another community', { communityId: 'community-2' }],
    ['a cancelled commitment', { status: 'CANCELLED' }],
    ['a commitment that starts later', { effectiveFrom: '2027-01-05' }],
    ['a day the crew does not work', { workingDays: ['MONDAY' as const] }],
    ['other hours', { hours: ['16:00', '21:00'] as [string, string] }],
  ])('does not use %s', (_, overrides) => {
    expect(crewIds(assign([visit(1)], [supply(overrides)]))).toEqual([null]);
  });

  it('skips inactive crews and keeps an existing crew', () => {
    expect(crewIds(assign([visit(1)], [supply()], { crews: [crew('crew-1', 'INACTIVE')] }))).toEqual([null]);
    expect(crewIds(assign([visit(1, { ...onCrew('crew-2') })], [supply()]))).toEqual(['crew-2']);
  });

  it('tries the commitment the plan was sold against first', () => {
    const supplies = [supply(), supply({ commitmentId: 'cmt-2', crewIds: ['crew-2'], quantity: 1 })];
    expect(crewIds(assign([visit(1), visit(2)], supplies, { soldCommitmentId: 'cmt-2' }))).toEqual(['crew-2', 'crew-1']);
  });

  it('prefers crews committed to the package, then uses the other crews of the community', () => {
    const supplies = [supply({ supportedOfferingIds: ['offering-2'] }), supply({ commitmentId: 'cmt-2', crewIds: ['crew-2'], quantity: 1 })];
    expect(crewIds(assign([visit(1), visit(2)], supplies))).toEqual(['crew-2', 'crew-1']);
  });

  it('shares one commitment between its crews', () => {
    expect(crewIds(assign([visit(1), visit(2), visit(3), visit(4)], [supply({ crewIds: ['crew-1', 'crew-2'], quantity: 3 })]))).toEqual(['crew-1', 'crew-1', 'crew-2', null]);
  });

  it('does not count a stored copy of the same visit against the crew', () => {
    const stored = visit(1, { ...onCrew('crew-1'), planId: 'plan-1' });
    expect(crewIds(assign([visit(1)], [supply({ quantity: 1 })], { booked: new Map([[DATE, [stored]]]) }))).toEqual(['crew-1']);
  });
});

describe('crewDayCapacities', () => {
  it('counts committed, assigned and available visits per crew', () => {
    const visits = [visit(1, onCrew('crew-1')), visit(2, { ...onCrew('crew-1'), status: 'CANCELLED' }), visit(3)];
    expect(crewDayCapacities({ supplies: [supply({ quantity: 10 })], visits, date: DATE })).toEqual([
      { crewId: 'crew-1', committedVisits: 10, assignedVisits: 1, availableVisits: 9 },
    ]);
  });

  it('limits both sides to the community and never goes below zero', () => {
    const visits = [visit(1, onCrew('crew-1')), visit(2, onCrew('crew-1')), visit(3, { ...onCrew('crew-1'), communityId: 'community-2' })];
    const supplies = [supply({ quantity: 1 }), supply({ commitmentId: 'cmt-2', communityId: 'community-2', quantity: 5 })];
    expect(crewDayCapacities({ supplies, visits, date: DATE, communityId: 'community-1' })).toEqual([
      { crewId: 'crew-1', committedVisits: 1, assignedVisits: 2, availableVisits: 0 },
    ]);
  });
});
