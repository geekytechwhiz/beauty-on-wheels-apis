import { describeWithDynamo, vendorTable } from '../testing/vendor-table.test-helper';

import { VendorCommitmentEventPayloadSchema } from '@api-hub/event-platform';
import type { LambdaRequest } from '@api-hub/utils';

import type { CapacityCommitmentDdbItem } from '../domain/capacity-commitment';
import { reductionValidatorWithInventory } from '../domain/capacity-change';
import { WORKFORCE_ROUTES } from '../handlers/workforce-handler';
import type { CatalogEntityLookup } from '../integrations/catalog-entity-lookup';
import { CrewMapper, defaultTeamId } from '../mappers/crew.mapper';
import { CapacityChangeRequestsRepository } from '../repositories/capacity-change-requests.repository';
import { CapabilitiesRepository } from '../repositories/capabilities.repository';
import { CapacityProposalsRepository } from '../repositories/capacity-proposals.repository';
import { CommunitiesRepository } from '../repositories/communities.repository';
import { CrewRepository } from '../repositories/crew.repository';
import { StaffRepository } from '../repositories/staff.repository';
import { VendorsRepository } from '../repositories/vendors.repository';
import { WorkforceRepository } from '../repositories/workforce.repository';
import {
  validateAcceptCapacityProposalRequest,
  validateCreateCapacityProposalRequest,
} from '../schemas/capacity-proposals.schema';
import { VendorKeyBuilder } from '../utils/constants/vendor-key-builder';
import { CapacityChangeRequestsService } from './capacity-change-requests.service';
import { CapacityProposalsService } from './capacity-proposals.service';
import { CrewSupplyGuard } from './crew-supply-guard';
import { WorkforceService } from './workforce.service';

const NOW = new Date('2026-11-01T08:00:00.000Z');
const AT = '2026-10-01T00:00:00.000Z';
const WEEKDAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'] as const;

let sequence = 0;
/** Every test works in its own vendor partition. */
let V = '';
let TEAM = '';

interface CallInput {
  body?: unknown;
  path?: Record<string, string>;
  query?: Record<string, string>;
  key?: string;
  as?: 'admin' | 'owner' | 'stranger';
}

function call(input: CallInput = {}): LambdaRequest {
  const as = input.as ?? 'owner';
  const userId = { admin: 'admin-1', owner: `owner-${V}`, stranger: 'user-9' }[as];
  const pathParameters = { vendorId: V, ...input.path };
  return {
    event: { headers: { 'Idempotency-Key': input.key ?? `key-${sequence += 1}` } },
    pathParameters,
    params: { ...pathParameters, ...input.query },
    body: input.body,
    context: {
      correlationId: 'corr-1',
      authContext: { identityId: `id-${userId}`, userId, roles: as === 'admin' ? ['admin'] : [], permissions: [], claims: {} },
    },
  } as unknown as LambdaRequest;
}

async function failure(promise: Promise<unknown>): Promise<{ statusCode?: number; codes: string[]; details: Array<Record<string, unknown>> }> {
  try {
    await promise;
  } catch (error) {
    const err = error as { statusCode?: number; code?: string; details?: Array<Record<string, unknown>> };
    const details = err.details ?? [];
    return { statusCode: err.statusCode, codes: details.some((item) => item.code) ? details.map((item) => String(item.code)) : [String(err.code)], details };
  }
  throw new Error('Expected the call to be refused');
}

describeWithDynamo('Workforce-based capacity on DynamoDB', () => {
  const catalog = {
    packageWorkload: jest.fn().mockResolvedValue({ visitDurationMinutes: 10, requiredWorkers: 1 }),
    assertPackagesExist: jest.fn().mockResolvedValue(undefined),
  };
  const repository = new WorkforceRepository();
  const proposalsRepository = new CapacityProposalsRepository();
  const vendors = new VendorsRepository();
  const staffRepository = new StaffRepository();
  const communities = new CommunitiesRepository();
  const capabilities = new CapabilitiesRepository();
  const now = () => NOW;
  const workforce = new WorkforceService(repository, vendors, staffRepository, communities, capabilities, catalog, now);
  const proposals = new CapacityProposalsService(
    proposalsRepository, communities, vendors, new CrewRepository(), staffRepository,
    catalog as unknown as CatalogEntityLookup,
    { now, capabilitiesRepository: capabilities, workforceRepository: repository, workforce },
  );
  let reservationsAtRisk: jest.Mock;
  let changes: CapacityChangeRequestsService;

  beforeAll(() => vendorTable.create());
  afterAll(() => vendorTable.drop());

  beforeEach(async () => {
    V = `v${sequence += 1}`;
    TEAM = defaultTeamId(V);
    catalog.packageWorkload.mockResolvedValue({ visitDurationMinutes: 10, requiredWorkers: 1 });
    reservationsAtRisk = jest.fn().mockResolvedValue(false);
    changes = new CapacityChangeRequestsService(
      new CapacityChangeRequestsRepository(), proposalsRepository, vendors, new CrewRepository(), now,
      new CrewSupplyGuard(new CrewRepository(), staffRepository, capabilities, repository),
      reductionValidatorWithInventory({ reservationsAtRisk }), repository, catalog,
    );
    await vendorTable.put(
      { PK: VendorKeyBuilder.vendorPk(V), SK: 'PROFILE', vendorId: V, ownerUserId: `owner-${V}`, status: 'ACTIVE', operationalStatus: 'ONLINE', entityType: 'Vendor' },
      CrewMapper.defaultTeam(V, AT),
      ...['c1', 'c2', 'c3'].map((communityId) => community(communityId, 'APPROVED')),
      { PK: VendorKeyBuilder.vendorPk(V), SK: 'CAPABILITIES', vendorId: V, packageIds: ['pkg-a', 'pkg-b'], entityType: 'Capabilities' },
      ...['s1', 's2', 's3', 's4'].map((staffId) => person(staffId)),
    );
  });

  const community = (communityId: string, approvalStatus: string) => ({
    PK: VendorKeyBuilder.vendorPk(V), SK: VendorKeyBuilder.communitySk(communityId), vendorId: V, communityId, status: 'ACTIVE', approvalStatus, entityType: 'VendorCommunity',
  });
  const person = (staffId: string, status = 'ACTIVE') => ({
    PK: VendorKeyBuilder.vendorPk(V), SK: VendorKeyBuilder.staffSk(staffId), staffId, vendorId: V, name: staffId.toUpperCase(), phoneNumber: '+919800000000', status, createdAt: AT, updatedAt: AT, entityType: 'Staff',
  });
  const rows = async (entityType: string) => (await vendorTable.rows(entityType)).filter((row) => row.PK === VendorKeyBuilder.vendorPk(V));

  const join = (staffId: string, team = TEAM, dates: object = {}) =>
    workforce.addMember(call({ path: { crewId: team }, body: { staffId, ...dates } }));
  const staffTeam = async (...staffIds: string[]) => { for (const staffId of staffIds) await join(staffId); };
  const secondTeam = async (...staffIds: string[]) => {
    const crewId = `TM-B-${V}`;
    await vendorTable.put({ ...CrewMapper.defaultTeam(V, AT), SK: VendorKeyBuilder.crewSk(crewId), crewId, name: 'Team B', isDefault: undefined });
    for (const staffId of staffIds) await join(staffId, crewId);
    return crewId;
  };
  const hours = (communityId: string, startTime: string, endTime: string, extra: object = {}) =>
    ({ communityId, daysOfWeek: [...WEEKDAYS], startTime, endTime, effectiveFrom: '2026-11-02', ...extra });
  const cover = (communityId: string, startTime: string, endTime: string, extra: object = {}, options: CallInput = {}) =>
    workforce.createCoverage(call({ body: { teamId: TEAM, ...hours(communityId, startTime, endTime, extra) }, ...options }));

  const propose = async (input: { offeringId?: string; quantity?: number; endDate?: string | null; startTime?: string; endTime?: string; communityId?: string } = {}) => {
    const request = call({
      as: 'admin',
      body: {
        vendorId: V,
        communityId: input.communityId ?? 'c1',
        packageScope: { offeringId: input.offeringId ?? 'pkg-a', label: 'Daily wash' },
        serviceWindow: { startDate: '2026-11-02', ...(input.endDate === undefined ? {} : { endDate: input.endDate }) },
        quantity: input.quantity ?? 20,
        responseDeadline: '2026-11-20T00:00:00.000Z',
        proposedPayoutRate: { amountMinor: 5000, currency: 'INR' },
        capacityTerms: {
          capacityUnit: 'crewMinutes',
          capacityMode: 'WORKFORCE_BASED',
          timezone: 'Asia/Kolkata',
          workingDays: [...WEEKDAYS],
          workingIntervals: [{ startTime: input.startTime ?? '06:00', endTime: input.endTime ?? '09:00' }],
        },
      },
    });
    validateCreateCapacityProposalRequest(request);
    return (await proposals.createcapacityproposal(request)).data;
  };
  const accept = async (proposalId: string, body: object = {}, key?: string) => {
    const request = call({ path: { proposalId }, body, ...(key ? { key } : {}) });
    validateAcceptCapacityProposalRequest(request);
    return (await proposals.acceptvendorcapacityproposal(request)).data;
  };
  const committed = async (input: Parameters<typeof propose>[0] = {}) => {
    const { proposalId } = await propose(input);
    await accept(proposalId);
    return (await rows('CapacityCommitment')).find((row) => row.proposalId === proposalId) as unknown as CapacityCommitmentDdbItem;
  };
  const commitment = async (commitmentId: string) =>
    (await rows('CapacityCommitment')).find((row) => row.commitmentId === commitmentId) as unknown as CapacityCommitmentDdbItem;

  describe('teams and members', () => {
    it('keeps ended memberships, plans future ones and records every change', async () => {
      await staffTeam('s1', 's2');
      await workforce.updateMember(call({ path: { crewId: TEAM, staffId: 's1' }, body: { effectiveTo: '2026-11-10' } }));
      await join('s1', TEAM, { effectiveFrom: '2026-12-01' });
      const { data } = await workforce.getSummary(call());
      expect(data).toMatchObject({ activeStaffCount: 4, unassignedStaffCount: 2, activeTeamCount: 1, approvedCommunityIds: ['c1', 'c2', 'c3'] });
      expect(data.teams[0]).toMatchObject({ isDefault: true, activeStaffCount: 2 });
      expect(data.staff.find((item) => item.staffId === 's2')).toMatchObject({ status: 'ACTIVE', workSchedule: null, offeringIds: null, teamIds: [TEAM] });
      expect(data.teams[0].members.filter((item) => item.staffId === 's1')).toEqual([
        expect.objectContaining({ effectiveFrom: '2026-11-01', effectiveTo: '2026-11-10', current: true }),
        expect.objectContaining({ effectiveFrom: '2026-12-01', effectiveTo: null, current: false }),
      ]);
      const history = await workforce.listChanges(call());
      expect(history.data.items).toHaveLength(4);
      expect(history.data.items[0]).toMatchObject({ kind: 'teamChanged', actorId: `owner-${V}`, teamId: TEAM });
      expect(JSON.stringify(data)).not.toContain('+9198');
    });

    it('refuses overlapping periods, past dates, unknown and inactive people', async () => {
      await staffTeam('s1');
      await expect(failure(join('s1', TEAM, { effectiveFrom: '2026-11-05' }))).resolves.toMatchObject({ statusCode: 400 });
      await expect(failure(join('s2', TEAM, { effectiveFrom: '2026-10-05' }))).resolves.toMatchObject({ codes: ['MEMBERSHIP_START_IN_PAST'] });
      await expect(join('nobody')).rejects.toThrow(/belong to this vendor/);
      await vendorTable.put(person('s3', 'INACTIVE'));
      await expect(join('s3')).rejects.toThrow(/Inactive staff/);
    });

    it('one person may serve two teams at different hours, not at the same hours', async () => {
      await staffTeam('s1');
      const teamB = await secondTeam('s2');
      await cover('c1', '06:00', '09:00');
      await workforce.createCoverage(call({ body: { teamId: teamB, ...hours('c2', '07:00', '10:00') } }));
      const refused = await failure(join('s1', teamB));
      expect(refused).toMatchObject({ statusCode: 409, codes: ['STAFF_SCHEDULE_OVERLAP'] });
      expect(refused.details[0]).toMatchObject({ resources: [{ type: 'staff', id: 's1' }] });
      const teamC = `TM-C-${V}`;
      await vendorTable.put({ ...CrewMapper.defaultTeam(V, AT), SK: VendorKeyBuilder.crewSk(teamC), crewId: teamC, isDefault: undefined });
      await workforce.createCoverage(call({ body: { teamId: teamC, ...hours('c3', '16:00', '18:00') } }));
      await expect(join('s1', teamC)).resolves.toMatchObject({ data: { activeStaffCount: 1 } });
    });
  });

  describe('recurring coverage', () => {
    it('serves several communities at different hours and never two at once', async () => {
      await staffTeam('s1');
      const first = await cover('c1', '06:00', '09:00');
      expect(first.data).toMatchObject({ effectiveTo: null, status: 'ACTIVE', version: 1, capacityMode: 'WORKFORCE_BASED' });
      await expect(cover('c2', '16:00', '19:00')).resolves.toBeDefined();
      expect((await failure(cover('c3', '08:00', '10:00'))).codes).toContain('TEAM_COMMUNITY_OVERLAP');
      expect((await failure(cover('c3', '09:15', '11:00'))).codes).toContain('INSUFFICIENT_TRAVEL_BUFFER');
      // Same hours on other days do not clash.
      await expect(cover('c3', '06:00', '09:00', { daysOfWeek: ['SATURDAY'] })).resolves.toBeDefined();
      expect(await rows('TeamServiceCoverage')).toHaveLength(3);
    });

    it('needs an approved community and returns the same coverage for a repeated key', async () => {
      await vendorTable.put(community('c2', 'SUSPENDED'));
      expect((await failure(cover('c2', '06:00', '09:00'))).codes).toEqual(['COMMUNITY_NOT_APPROVED']);
      const first = await cover('c1', '06:00', '09:00', {}, { key: 'same' });
      const second = await cover('c1', '06:00', '09:00', {}, { key: 'same' });
      expect(second.data.coverageId).toBe(first.data.coverageId);
      expect(await rows('TeamServiceCoverage')).toHaveLength(1);
      expect((await failure(cover('c1', '06:00', '09:00', { effectiveFrom: '2026-12-01' }, { key: 'same' }))).statusCode).toBe(409);
    });

    it('of concurrent overlapping requests exactly one is stored', async () => {
      await staffTeam('s1');
      const outcomes = await Promise.allSettled(['c1', 'c2', 'c3'].map((id) => cover(id, '06:00', '09:00')));
      expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
      expect(await rows('TeamServiceCoverage')).toHaveLength(1);
    });

    it('of a membership change and a coverage that clash, whichever comes second is refused', async () => {
      await staffTeam('s1');
      const teamB = await secondTeam('s2');
      await cover('c1', '06:00', '09:00');
      const [joined, covered] = await Promise.allSettled([
        join('s1', teamB),
        workforce.createCoverage(call({ body: { teamId: teamB, ...hours('c2', '06:00', '09:00') } })),
      ]);
      expect([joined.status, covered.status].sort()).toEqual(['fulfilled', 'rejected']);
      const members = (await rows('Crew')).find((row) => row.crewId === teamB)!.staffIds as string[];
      const onTeamB = (await rows('TeamServiceCoverage')).filter((row) => row.teamId === teamB);
      expect(members.includes('s1') && onTeamB.length > 0).toBe(false);
    });

    it('concurrent changes that do not conflict all succeed', async () => {
      const results = await Promise.all(['s1', 's2', 's3'].map((staffId) => join(staffId)));
      expect(results).toHaveLength(3);
      expect((await workforce.getSummary(call())).data.teams[0].activeStaffCount).toBe(3);
    });

    it('lists the coverage of a community for administrators only', async () => {
      await cover('c1', '06:00', '09:00');
      const page = await workforce.listCommunityCoverages(call({ as: 'admin', path: { communityId: 'c1' } }));
      expect(page.data.items.filter((item) => item.vendorId === V)).toHaveLength(1);
      expect(page.data.items[0]).not.toHaveProperty('PK');
      await expect(workforce.listCommunityCoverages(call({ path: { communityId: 'c1' } }))).rejects.toThrow();
    });

    it('refuses callers who do not belong to the vendor', async () => {
      await expect(failure(cover('c1', '06:00', '09:00', {}, { as: 'stranger' }))).resolves.toMatchObject({ statusCode: 403 });
      await expect(failure(workforce.getSummary(call({ as: 'stranger' })))).resolves.toMatchObject({ statusCode: 403 });
      expect(await rows('TeamServiceCoverage')).toHaveLength(0);
    });
  });

  describe('proposal acceptance', () => {
    it('previews 42 executable visits for three people, 180 minutes and 80 percent utilisation', async () => {
      await staffTeam('s1', 's2', 's3');
      const { data } = await workforce.validateCoverage(call({ body: { ...hours('c1', '06:00', '09:00'), offeringIds: ['pkg-a'], visitsPerDay: 42 } }));
      expect(data).toMatchObject({ feasible: true, selectedTeamId: TEAM, workload: { visitDurationMinutes: 10, requiredWorkers: 1 } });
      expect(data.teams[0].capacity).toMatchObject({ availableMembers: 3, plannedMinutes: 432, theoreticalVisits: 43, executableVisits: 42 });
      const over = await workforce.validateCoverage(call({ body: { ...hours('c1', '06:00', '09:00'), offeringIds: ['pkg-a'], visitsPerDay: 43 } }));
      expect(over.data).toMatchObject({ feasible: false, selectedTeamId: null });
      expect(over.data.teams[0].conflicts[0]).toMatchObject({ code: 'COMMITTED_CAPACITY_SHORTFALL' });
      expect(await rows('TeamServiceCoverage')).toHaveLength(0);
    });

    it('accepts an open-ended proposal, picks the default team and creates coverage, revision and event together', async () => {
      await staffTeam('s1', 's2', 's3');
      const { proposalId } = await propose();
      const preview = await proposals.getvendorproposalfeasibility(call({ path: { proposalId } }));
      expect(preview.data).toMatchObject({ feasible: true, selectedTeamId: TEAM });

      const accepted = await accept(proposalId);
      expect(accepted).toMatchObject({ status: 'ACCEPTED', serviceWindow: { endDate: null } });
      const [stored] = await rows('CapacityCommitment') as unknown as CapacityCommitmentDdbItem[];
      const [coverage] = await rows('TeamServiceCoverage');
      expect(coverage).toMatchObject({ teamId: TEAM, communityId: 'c1', effectiveTo: null });
      expect(stored).toMatchObject({
        window: { endDate: '9999-12-31' },
        capacityTerms: {
          operationalBufferPercent: 20,
          crewIds: [TEAM],
          workload: { visitDurationMinutes: 10, requiredWorkers: 1 },
          workforce: { capacityMode: 'WORKFORCE_BASED', coverageId: coverage.coverageId, teamId: TEAM, maxVisitsPerDay: 20 },
        },
      });
      expect(stored.capacityTerms?.workforce?.members.map((item) => item.memberId)).toEqual(['s1', 's2', 's3']);
      const events = (await vendorTable.rows()).filter((row) => row.eventType === 'VendorCommitmentActivated' && JSON.stringify(row).includes(stored.commitmentId));
      expect(events).toHaveLength(1);
      expect(() => VendorCommitmentEventPayloadSchema.parse(events[0].payload)).not.toThrow();
    });

    it('a second package shares the coverage and its people, within the remaining minutes', async () => {
      await staffTeam('s1', 's2', 's3');
      const first = await committed({ quantity: 20 });
      const second = await committed({ offeringId: 'pkg-b', quantity: 22 });
      expect(await rows('TeamServiceCoverage')).toHaveLength(1);
      expect(second.capacityTerms?.workforce?.coverageId).toBe(first.capacityTerms?.workforce?.coverageId);
      expect(second.capacityPoolId).toBe(first.capacityPoolId);
      const { proposalId } = await propose({ quantity: 1 });
      const refused = await failure(accept(proposalId));
      expect(refused).toMatchObject({ statusCode: 409, codes: ['COMMITTED_CAPACITY_SHORTFALL'] });
      expect(await rows('CapacityCommitment')).toHaveLength(2);
    });

    it('of two concurrent acceptances that do not fit together only one succeeds', async () => {
      await staffTeam('s1', 's2', 's3');
      const [a, b] = [await propose({ quantity: 30 }), await propose({ offeringId: 'pkg-b', quantity: 30 })];
      const outcomes = await Promise.allSettled([accept(a.proposalId), accept(b.proposalId)]);
      expect(outcomes.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
      expect(await rows('CapacityCommitment')).toHaveLength(1);
      expect(await rows('TeamServiceCoverage')).toHaveLength(1);
    });

    it('a repeated acceptance returns the same commitment', async () => {
      await staffTeam('s1');
      const { proposalId } = await propose({ quantity: 5 });
      const first = await accept(proposalId, {}, 'accept-1');
      const second = await accept(proposalId, {}, 'accept-1');
      expect(second.commitmentId).toBe(first.commitmentId);
      expect(await rows('CapacityCommitment')).toHaveLength(1);
    });

    it('moves on to another team when the default team is busy elsewhere, and explains when none is left', async () => {
      await staffTeam('s1');
      await cover('c2', '06:00', '09:00');
      const { proposalId } = await propose({ quantity: 5 });
      const refused = await failure(accept(proposalId));
      expect(refused.codes).toContain('TEAM_COMMUNITY_OVERLAP');
      expect(refused.details[0]).toMatchObject({ teamId: TEAM, conflictingCommunityId: 'c2' });
      const teamB = await secondTeam('s2');
      await accept(proposalId);
      expect((await rows('CapacityCommitment'))[0]).toMatchObject({ capacityTerms: { crewIds: [teamB] } });
    });

    it('refuses acceptance without people and without community approval', async () => {
      const { proposalId } = await propose({ quantity: 5 });
      expect((await failure(accept(proposalId))).codes).toEqual(['INSUFFICIENT_WORKFORCE']);
      await staffTeam('s1');
      await vendorTable.put(community('c1', 'SUSPENDED'));
      expect((await failure(accept(proposalId))).codes).toEqual(['COMMUNITY_NOT_APPROVED']);
    });

    it('needs two people at the same time for a two-person visit', async () => {
      catalog.packageWorkload.mockResolvedValue({ visitDurationMinutes: 60, requiredWorkers: 2 });
      await staffTeam('s1');
      const { proposalId } = await propose({ quantity: 2 });
      expect((await failure(accept(proposalId))).codes).toEqual(['INSUFFICIENT_WORKFORCE']);
      await staffTeam('s2');
      await expect(accept(proposalId)).resolves.toMatchObject({ status: 'ACCEPTED' });
    });
  });

  describe('changes after acceptance', () => {
    it('republishes the commitment when people join, leave or change hours, and reports the shortfall', async () => {
      await staffTeam('s1', 's2', 's3');
      const { commitmentId } = await committed({ quantity: 40 });
      const joined = await join('s4');
      expect(joined.meta).toEqual({ conflicts: [], republishedCommitmentIds: [commitmentId] });
      expect(await commitment(commitmentId)).toMatchObject({ commitmentVersion: 2 });

      await workforce.updateMember(call({ path: { crewId: TEAM, staffId: 's4' }, body: { effectiveTo: '2026-10-31' } }));
      const left = await workforce.updateMember(call({ path: { crewId: TEAM, staffId: 's3' }, body: { effectiveTo: '2026-12-31' } }));
      expect(left.meta.conflicts).toEqual([expect.objectContaining({ code: 'COMMITTED_CAPACITY_SHORTFALL', date: '2027-01-01' })]);
      const after = await commitment(commitmentId);
      expect(after).toMatchObject({ commitmentVersion: 4, status: 'ACTIVE' });
      expect(after.capacityTerms?.workforce?.members.find((item) => item.memberId === 's3')).toMatchObject({ effectiveTo: '2026-12-31' });

      const scheduled = await workforce.updateStaffSchedule(call({
        path: { staffId: 's1' },
        body: { workSchedule: { workingDays: ['MONDAY'], workingIntervals: [{ startTime: '06:00', endTime: '08:00' }] } },
      }));
      expect(scheduled.meta.republishedCommitmentIds).toEqual([commitmentId]);
      expect(await rows('CapacityCommitmentRevision')).toHaveLength(5);
    });

    it('suspending coverage stops sales, resuming restores them, terminating needs ended commitments', async () => {
      await staffTeam('s1');
      const { commitmentId, capacityTerms } = await committed({ quantity: 5 });
      const coverageId = capacityTerms!.workforce!.coverageId;
      const act = (action: string, version: number) =>
        workforce.coverageAction(call({ path: { coverageId, action }, body: { version, reason: 'Festival' } }));
      expect((await act('suspend', 1)).data).toMatchObject({ status: 'SUSPENDED', version: 2 });
      expect(await commitment(commitmentId)).toMatchObject({ salesBlocked: true, status: 'ACTIVE' });
      expect((await failure(act('resume', 1))).codes).toEqual(['VERSION_CONFLICT']);
      expect((await act('resume', 2)).data.status).toBe('ACTIVE');
      expect(await commitment(commitmentId)).toMatchObject({ salesBlocked: false });
      expect((await failure(act('terminate', 3))).codes).toEqual(['COVERAGE_HAS_COMMITMENTS']);
    });

    it('a suspended vendor or withdrawn community approval stops new sales, keeps the commitment, and is lifted with the cause', async () => {
      await staffTeam('s1', 's2', 's3');
      const first = await committed({ quantity: 10 });
      const [profile] = await rows('Vendor');
      const sync = () => workforce.syncSalesState({ vendorId: V, actorId: 'admin-1' });
      expect(await sync()).toEqual([]);

      await vendorTable.put({ ...profile, status: 'SUSPENDED' });
      expect(await sync()).toEqual([first.commitmentId]);
      expect(await commitment(first.commitmentId)).toMatchObject({ status: 'ACTIVE', salesBlocked: true, commitmentVersion: 2 });
      expect(await sync()).toEqual([]);

      // The vendor is back, the community is not.
      await vendorTable.put(profile, community('c1', 'SUSPENDED'));
      expect(await sync()).toEqual([]);
      await vendorTable.put(community('c1', 'APPROVED'));
      expect(await sync()).toEqual([first.commitmentId]);
      expect(await commitment(first.commitmentId)).toMatchObject({ salesBlocked: false, commitmentVersion: 3 });

      // Resuming coverage does not reopen sales of a suspended vendor.
      const [coverage] = await rows('TeamServiceCoverage');
      const act = (action: string, version: number) => workforce.coverageAction(call({ path: { coverageId: coverage.coverageId as string, action }, body: { version, reason: 'Road works' } }));
      await act('suspend', 1);
      await vendorTable.put({ ...profile, status: 'SUSPENDED' });
      await workforce.coverageAction(call({ as: 'admin', path: { coverageId: coverage.coverageId as string, action: 'resume' }, body: { version: 2, reason: 'Done' } })).catch(() => undefined);
      expect(await commitment(first.commitmentId)).toMatchObject({ salesBlocked: true });
    });

    it('new hours reach the commitments; taking hours away needs a confirming administrator', async () => {
      await staffTeam('s1');
      const { commitmentId, capacityTerms } = await committed({ quantity: 5 });
      const path = { coverageId: capacityTerms!.workforce!.coverageId };
      await workforce.updateCoverage(call({ path, body: { version: 1, endTime: '10:00' } }));
      expect(await commitment(commitmentId)).toMatchObject({ capacityTerms: { workingIntervals: [{ startTime: '06:00', endTime: '10:00' }] } });
      const shorter = { version: 2, endTime: '08:00', confirmImpact: true };
      expect((await failure(workforce.updateCoverage(call({ path, body: shorter })))).statusCode).toBe(403);
      expect((await failure(workforce.updateCoverage(call({ as: 'admin', path, body: { ...shorter, confirmImpact: false } })))).codes).toEqual(['COVERAGE_REDUCTION_NOT_CONFIRMED']);
      await workforce.updateCoverage(call({ as: 'admin', path, body: shorter }));
      expect(await commitment(commitmentId)).toMatchObject({ commitmentVersion: 3, capacityTerms: { workingIntervals: [{ startTime: '06:00', endTime: '08:00' }] } });
      const { data } = await workforce.getCoverage(call({ path }));
      expect(data).toMatchObject({ version: 3, commitments: [{ commitmentId, visitsPerDay: 5, salesBlocked: false }] });
    });

    it('quantity grows only into free minutes; hours are changed on the coverage', async () => {
      await staffTeam('s1');
      const { commitmentId } = await committed({ quantity: 5 });
      const request = (body: object) => changes.create(call({ body: { commitmentId, reason: 'More demand', ...body } }));
      const decide = (requestId: string, body: object = {}) => changes.approve(call({ as: 'admin', path: { requestId }, body }));
      expect((await failure(request({ requestedTerms: { workingIntervals: [{ startTime: '05:00', endTime: '09:00' }] } }))).codes).toEqual(['CHANGE_TEAM_COVERAGE']);

      const tooMuch = await request({ requestedQuantity: 15 });
      expect((await failure(decide(tooMuch.requestId))).codes).toEqual(['COMMITTED_CAPACITY_SHORTFALL']);
      await changes.reject(call({ as: 'admin', path: { requestId: tooMuch.requestId }, body: { reason: 'Does not fit' } }));

      const more = await request({ requestedQuantity: 14 });
      await decide(more.requestId);
      expect(await commitment(commitmentId)).toMatchObject({ quantity: 14, capacityTerms: { workforce: { maxVisitsPerDay: 14 } } });

      reservationsAtRisk.mockResolvedValue(true);
      const end = await request({ requestedEffectiveTo: '2026-12-31' });
      expect((await failure(decide(end.requestId))).codes).toEqual(['REPLACEMENT_COVERAGE_REQUIRED']);
      await decide(end.requestId, { replacementCoverageDecision: { decision: 'BLOCK_SALES' } });
      expect(await commitment(commitmentId)).toMatchObject({ window: { endDate: '2026-12-31' }, salesBlocked: true });
      const reopened = await request({ requestedEffectiveTo: null });
      expect(reopened).toMatchObject({ requestedEffectiveTo: null });
    });
  });

  it('every route has an operation', () => {
    expect(Object.keys(WORKFORCE_ROUTES)).toHaveLength(16);
  });
});
