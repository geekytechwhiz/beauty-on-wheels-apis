import type { PartnerActor, PartnerInternalClient } from '../../clients/partner-internal.client';
import { ManagerInsightsService } from './manager-insights.service';

const actor: PartnerActor = { userId: 'user-1', vendorId: 'vendor-1', roles: ['VENDOR'], permissions: [], correlationId: 'c-1' };
/** 12:00 in Asia/Kolkata. */
const now = () => new Date('2026-12-28T06:30:00.000Z');
const TODAY = '2026-12-28';
const TOMORROW = '2026-12-29';

const visit = (visitId: string, overrides: Record<string, unknown> = {}) => ({
  visitId, planId: `p-${visitId}`, communityId: 'c-1', crewId: 'crew-1', date: TODAY, status: 'SCHEDULED',
  window: { startTime: '16:00', endTime: '18:00' }, service: { serviceId: 's', name: 'Wash', estimatedMinutes: 30 }, ...overrides,
});
const reported = (issueId: string, overrides: Record<string, unknown> = {}) => ({
  issueId, type: 'SAFETY_CONCERN', status: 'ACTION_REQUIRED', blocksVisit: true, createdAt: '2026-12-28T04:00:00.000Z', updatedAt: '2026-12-28T04:00:00.000Z', ...overrides,
});
const crew = (crewId: string, name: string, overrides: Record<string, unknown> = {}) => ({
  crewId, vendorId: 'vendor-1', name, vanLabel: 'V', status: 'ACTIVE', availabilityStatus: 'AVAILABLE', capacityPerDay: 4,
  staff: [{ staffId: `${crewId}-s1`, name: 'Ravi', status: 'ACTIVE' }], ...overrides,
});
const figures = { sellableMinutes: 200, heldMinutes: 0, soldMinutes: 120, renewalReservedMinutes: 0, availableMinutes: 80, deficitMinutes: 0, utilizationPercent: 60 };
const proposal = (proposalId: string, overrides: Record<string, unknown> = {}) => ({
  proposalId, communityId: 'c-2', quantity: 12, status: 'SENT', responseDeadline: '2026-12-31T06:30:00.000Z',
  proposedPayoutRate: { amountMinor: 45000, currency: 'INR' }, capacitySummary: { peakDailyProductiveCrewMinutes: 480 }, ...overrides,
});

interface Sources {
  today?: unknown[]; tomorrow?: unknown[]; issues?: unknown[]; issuesAvailable?: boolean; crews?: unknown[]; proposals?: unknown[];
  capacity?: jest.Mock; staff?: jest.Mock; vendor?: jest.Mock; booking?: jest.Mock;
}
function build(source: Sources = {}) {
  const readBooking = source.booking ?? jest.fn().mockResolvedValue({
    timezone: 'Asia/Kolkata', sourceAsOf: 'x', issuesAvailable: source.issuesAvailable ?? true, issues: source.issues ?? [],
    days: [{ date: TODAY, visits: source.today ?? [] }, { date: TOMORROW, visits: source.tomorrow ?? [] }],
  });
  const readVendor = source.vendor ?? jest.fn(async (_actor: unknown, query: Record<string, unknown>) => ({
    ...(query.includeCrews ? { crews: source.crews ?? [crew('crew-1', 'North Crew')] } : {}),
    ...(query.includeProposals ? { proposals: source.proposals ?? [] } : {}),
    ...(query.communityIds ? { communities: [{ communityId: 'c-1', name: 'Green Acres' }, { communityId: 'c-2', name: 'Lakeview' }] } : {}),
  }));
  const getVendorCapacityOverview = source.capacity ?? jest.fn().mockResolvedValue({ vendorId: 'vendor-1', totals: figures, dates: [{ ...figures, date: TODAY }], pools: [], issues: [] });
  const getVendorStaffAvailability = source.staff ?? jest.fn().mockResolvedValue({ vendorId: 'vendor-1', rosterAvailable: true, days: [] });
  return {
    readVendor, getVendorCapacityOverview,
    service: new ManagerInsightsService({ readBooking, readVendor } as unknown as PartnerInternalClient, { getVendorCapacityOverview, getVendorStaffAvailability }, now),
  };
}

describe('ManagerInsightsService issues (L16)', () => {
  it('ranks every problem by severity, with who and where', async () => {
    const { service } = build({
      today: [
        visit('blocked', { status: 'BLOCKED' }),
        visit('late-1', { window: { startTime: '08:00', endTime: '10:00' } }),
        visit('late-2', { window: { startTime: '08:00', endTime: '10:00' } }),
        visit('free', { crewId: undefined }),
        visit('done', { status: 'COMPLETED', reviewStatus: 'PENDING_REVIEW' }),
        visit('refused', { status: 'COMPLETED', reviewStatus: 'REJECTED' }),
        visit('missed', { status: 'MISSED' }),
      ],
      tomorrow: [visit('next', { date: TOMORROW, crewId: undefined })],
      issues: [reported('i-1', { visitId: 'blocked' }), reported('i-2', { status: 'RESOLVED', visitId: 'free' }), reported('i-3', { visitId: 'done' })],
    });
    const { issues } = await service.get(actor);
    expect(issues.items.map((item) => [item.severity, item.kind, item.visitCount])).toEqual([
      ['critical', 'overdueVisits', 2], ['critical', 'unassignedVisits', 1],
      ['high', 'blockedVisits', 1], ['high', 'workRejected', 1],
      ['medium', 'missedVisits', 1], ['medium', 'unassignedVisits', 1],
      ['low', 'pendingReview', 1],
    ]);
    expect(issues).toMatchObject({ total: 7, bySeverity: { critical: 2, high: 2, medium: 2, low: 1 }, visitsCheckedThrough: TOMORROW });
    expect(issues.items[2]).toMatchObject({
      issueId: 'i-1', issueType: 'SAFETY_CONCERN', reportedAt: '2026-12-28T04:00:00.000Z', recommendedAction: 'resolveIssue',
      community: { communityId: 'c-1', displayName: 'Green Acres' }, crew: { crewId: 'crew-1', displayName: 'North Crew' },
    });
  });

  it('names members who are off and crews that cannot work, only where they have visits', async () => {
    const { service } = build({
      today: [visit('a'), visit('b', { crewId: 'crew-2' })],
      crews: [crew('crew-1', 'North Crew'), crew('crew-2', 'South Crew', { availabilityStatus: 'UNAVAILABLE' }), crew('crew-3', 'Idle', { availabilityStatus: 'UNAVAILABLE' })],
      staff: jest.fn().mockResolvedValue({ rosterAvailable: true, days: [{ date: TODAY, summary: { available: 1, unavailable: 2, notConfirmed: 0 }, staff: [
        { staffId: 's-1', name: 'Ravi', status: 'unavailable', crewIds: ['crew-1'] },
        { staffId: 's-9', name: 'Asha', status: 'unavailable', crewIds: ['crew-3'] },
      ] }] }),
    });
    const { issues } = await service.get(actor);
    expect(issues.items).toEqual([
      expect.objectContaining({ kind: 'crewUnavailable', severity: 'critical', crew: { crewId: 'crew-2', displayName: 'South Crew' } }),
      expect.objectContaining({ kind: 'staffUnavailable', severity: 'high', visitCount: 1, staff: [{ staffId: 's-1', displayName: 'Ravi' }] }),
    ]);
  });

  it('says so when reported problems could not be read', async () => {
    const { service } = build({ issuesAvailable: false });
    expect((await service.get(actor)).sections.issues).toEqual({ available: false, reason: 'DEPENDENCY_UNAVAILABLE' });
  });
});

describe('ManagerInsightsService capacity shortage (L17)', () => {
  it('lists short dates, the communities, their crews and the commitments at stake', async () => {
    const commitment = { commitmentId: 'cm-1', status: 'ACTIVE', salesBlocked: false, offeringIds: [], effectiveFrom: '2026-12-01', effectiveTo: null, maxVisitsPerDay: 10, usedVisits: 9 };
    const { service, getVendorCapacityOverview } = build({
      capacity: jest.fn().mockResolvedValue({
        vendorId: 'vendor-1', totals: figures, issues: [],
        dates: [{ ...figures, date: TODAY }, { ...figures, date: TOMORROW, sellableMinutes: 60, deficitMinutes: 60 }, { ...figures, date: '2027-01-02', sellableMinutes: 90, deficitMinutes: 30 }],
        pools: [
          { capacityPoolId: 'pool-1', communityId: 'c-1', teamIds: ['crew-1'], totals: { ...figures, deficitMinutes: 90 }, openShortages: 1, commitments: [commitment] },
          { capacityPoolId: 'pool-2', communityId: 'c-2', teamIds: [], totals: figures, openShortages: 0, commitments: [] },
        ],
      }),
      staff: jest.fn().mockResolvedValue({ rosterAvailable: true, days: [{ date: TOMORROW, summary: { available: 1, unavailable: 2, notConfirmed: 0 }, staff: [] }] }),
    });
    const result = await service.get(actor);
    expect(getVendorCapacityOverview).toHaveBeenCalledWith({ vendorId: 'vendor-1', fromDate: TODAY, toDate: '2027-01-10' });
    expect(result.capacityShortage).toEqual({
      hasShortage: true, unit: 'minutes', deficitMinutes: 90,
      dates: [
        { date: TOMORROW, requiredMinutes: 120, workingMinutes: 60, deficitMinutes: 60, unavailableStaff: 2 },
        { date: '2027-01-02', requiredMinutes: 120, workingMinutes: 90, deficitMinutes: 30, unavailableStaff: null },
      ],
      communities: [{
        communityId: 'c-1', displayName: 'Green Acres', deficitMinutes: 90, openShortages: 1,
        crews: [{ crewId: 'crew-1', displayName: 'North Crew' }],
        commitments: [{ commitmentId: 'cm-1', status: 'ACTIVE', effectiveFrom: '2026-12-01', effectiveTo: null, maxVisitsPerDay: 10 }],
      }],
    });
    expect(result.issues.items).toEqual([expect.objectContaining({ kind: 'capacityShortage', severity: 'high', date: TOMORROW, toDate: '2027-01-02', deficitMinutes: 90 })]);
  });
});

describe('ManagerInsightsService growth (L18)', () => {
  it('shows open proposals beside current use, soonest reply first, with no invented earning', async () => {
    const { service } = build({ proposals: [
      proposal('later'), proposal('sooner', { status: 'COUNTERED', responseDeadline: '2026-12-29T06:30:00.000Z', capacitySummary: undefined }),
      proposal('expired', { responseDeadline: '2026-12-27T06:30:00.000Z' }),
    ] });
    const { growth } = await service.get(actor);
    expect(growth).toMatchObject({
      openProposals: 2, awaitingYourReply: 1, earningEstimate: null, showAfterIssues: false,
      utilization: { percent: 60, workingMinutes: 200, availableMinutes: 80 },
      workforce: { availableCrews: 1, unavailableCrews: 0, activeCrewMembers: 1 },
    });
    expect(growth?.proposals.map((item) => [item.proposalId, item.requiredMinutesPerDay])).toEqual([['sooner', null], ['later', 480]]);
    expect(growth?.proposals[1]).toMatchObject({ community: { displayName: 'Lakeview' }, quantity: 12, proposedPayoutRate: { amountMinor: 45000, currency: 'INR' } });
  });

  it('steps back while something urgent is open', async () => {
    const { service } = build({ proposals: [proposal('p')], today: [visit('free', { crewId: undefined })] });
    expect((await service.get(actor)).growth?.showAfterIssues).toBe(true);
  });
});

describe('ManagerInsightsService sources', () => {
  it('returns null, not zero, for sources that are down', async () => {
    const down = () => jest.fn().mockRejectedValue(new Error('down'));
    const result = await build({ capacity: down(), staff: down(), vendor: down(), today: [visit('free', { crewId: undefined })] }).service.get(actor);
    expect(result).toMatchObject({ capacityShortage: null, growth: null, issues: { total: 1 } });
    expect(result.sections).toMatchObject({ capacity: { available: false }, crews: { available: false }, proposals: { available: false }, staffAvailability: { available: false } });
  });

  it('does not report no proposals when Vendor could not read them', async () => {
    const vendor = jest.fn().mockResolvedValue({ crews: [], proposals: [], unavailableSections: ['proposals'] });
    expect((await build({ vendor }).service.get(actor)).growth).toBeNull();
  });

  it('reads nothing else when Booking refuses the caller', async () => {
    const { service, readVendor, getVendorCapacityOverview } = build({ booking: jest.fn().mockRejectedValue(Object.assign(new Error('no'), { statusCode: 403 })) });
    await expect(service.get(actor)).rejects.toMatchObject({ statusCode: 403 });
    expect(readVendor).not.toHaveBeenCalled();
    expect(getVendorCapacityOverview).not.toHaveBeenCalled();
  });
});
