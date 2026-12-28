import {
  ConditionalWriteConflictError,
  ConflictError,
  ForbiddenError,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';
import { VendorCommitmentEventPayloadSchema } from '@api-hub/event-platform';

import { CapacityCommitmentDdbItem, CapacityLedgerDdbItem, ServiceWindow } from '../domain/capacity-commitment';
import { CapacityProposalDdbItem } from '../domain/capacity-proposal';
import { CapacityCommitmentRevisionDdbItem } from '../domain/commitment-supply';
import { CAPACITY_UNIT, CrewCapacityTerms } from '../domain/crew-capacity';
import { CatalogEntityLookup } from '../integrations/catalog-entity-lookup';
import { CapabilitiesRepository } from '../repositories/capabilities.repository';
import { ACCEPT_TX, CapacityProposalsRepository } from '../repositories/capacity-proposals.repository';
import { CommunitiesRepository } from '../repositories/communities.repository';
import { CrewRepository } from '../repositories/crew.repository';
import { StaffRepository } from '../repositories/staff.repository';
import { VendorsRepository } from '../repositories/vendors.repository';
import { CrewDdbItem, StaffDdbItem, VendorDdbItem } from '../types/repository.types';
import { CapacityProposalsService } from './capacity-proposals.service';

const NOW = new Date('2026-11-01T00:00:00.000Z');
/** Monday 2026-11-02 .. Sunday 2026-11-08. */
const WINDOW: ServiceWindow = {
  startDate: '2026-11-02',
  endDate: '2026-11-08',
  dailyWindow: { startTime: '09:00', endTime: '18:00' },
  daysOfWeek: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'],
};

const TERMS: CrewCapacityTerms = {
  capacityUnit: CAPACITY_UNIT.CREW_MINUTES,
  timezone: 'Asia/Kolkata',
  workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'],
  workingIntervals: [{ startTime: '09:00', endTime: '18:00' }],
  breakIntervals: [{ startTime: '13:00', endTime: '14:00' }],
  supportedOfferingIds: ['pkg_car_wash', 'pkg_interior'],
  operationalBufferPercent: 10,
  crewCount: 1,
};

type User = 'owner' | 'admin' | 'stranger';

function request(input: {
  user?: User;
  vendorId?: string;
  proposalId?: string;
  body?: unknown;
  key?: string;
  params?: Record<string, string>;
} = {}): LambdaRequest {
  const user = input.user ?? 'owner';
  const userId = { owner: 'owner-1', admin: 'admin-1', stranger: 'user-9' }[user];
  const roles = user === 'admin' ? ['admin'] : [];
  const pathParameters: Record<string, string> = { ...(input.params ?? {}) };
  if (input.vendorId) pathParameters.vendorId = input.vendorId;
  if (input.proposalId) pathParameters.proposalId = input.proposalId;
  return {
    event: { headers: { 'idempotency-key': input.key ?? 'key-1' } },
    pathParameters,
    params: pathParameters,
    body: input.body,
    context: {
      correlationId: 'corr-1',
      userContext: { userId, roles, permissions: [] },
      authContext: { userId, roles, permissions: [], claims: {} },
    },
  } as unknown as LambdaRequest;
}

function crew(id: string, status: 'ACTIVE' | 'INACTIVE' = 'ACTIVE', staffIds = ['s1', 's2']): CrewDdbItem {
  return { crewId: id, vendorId: 'vendor-1', status, staffIds } as unknown as CrewDdbItem;
}

function proposal(overrides: Partial<CapacityProposalDdbItem> = {}): CapacityProposalDdbItem {
  const proposalId = overrides.proposalId ?? 'cpr_1';
  return {
    PK: 'VENDOR#vendor-1',
    SK: `CAPACITY_PROPOSAL#${proposalId}`,
    GSI1PK: 'CAPACITY_PROPOSAL',
    GSI1SK: `STATUS#SENT#2026-10-30T00:00:00.000Z#${proposalId}`,
    GSI3PK: 'CAPACITY_COMMUNITY#com-1',
    GSI3SK: `PROPOSAL#2026-10-30T00:00:00.000Z#${proposalId}`,
    proposalId,
    vendorId: 'vendor-1',
    communityId: 'com-1',
    packageScope: { offeringId: 'pkg_car_wash', label: 'Car wash' },
    serviceWindow: WINDOW,
    quantity: 4,
    responseDeadline: '2026-11-05T00:00:00.000Z',
    proposedPayoutRate: { amountMinor: 25000, currency: 'INR' },
    status: 'SENT',
    history: [],
    capacityTerms: TERMS,
    createdBy: 'admin-1',
    idempotencyKey: 'create-key',
    version: 1,
    createdAt: '2026-10-30T00:00:00.000Z',
    updatedAt: '2026-10-30T00:00:00.000Z',
    entityType: 'CapacityProposal',
    ...overrides,
  };
}

function crewCommitment(
  commitmentId: string,
  crewIds: string[],
  window: Pick<ServiceWindow, 'startDate' | 'endDate'> = WINDOW,
  terms: Partial<CrewCapacityTerms> = {},
): CapacityCommitmentDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: `CAPACITY_COMMITMENT#${commitmentId}`,
    commitmentId,
    proposalId: `other_${commitmentId}`,
    vendorId: 'vendor-1',
    communityId: 'com-2',
    scope: { offeringId: 'pkg_car_wash', label: 'Car wash' },
    window: { ...WINDOW, ...window },
    quantity: 1,
    rate: { amountMinor: 25000, currency: 'INR' },
    status: 'ACTIVE',
    reservedSoldQuantity: 0,
    createdBy: 'admin-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    entityType: 'CapacityCommitment',
    schemaVersion: 2,
    commitmentVersion: 1,
    capacityPoolId: 'pool_other',
    capacityTerms: { ...TERMS, crewCount: undefined, crewIds, ...terms },
  };
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    const details = (error as { details?: Array<{ code?: string }> }).details;
    return details?.[0]?.code ?? (error as Error).constructor.name;
  }
  return undefined;
}

describe('CapacityProposalsService: crew-minute commitments', () => {
  let repository: jest.Mocked<CapacityProposalsRepository>;
  let crews: jest.Mocked<CrewRepository>;
  let staff: jest.Mocked<StaffRepository>;
  let capabilities: jest.Mocked<CapabilitiesRepository>;
  let service: CapacityProposalsService;

  function build(repo: CapacityProposalsRepository = repository) {
    return new CapacityProposalsService(
      repo,
      { assertApprovedCoverage: jest.fn().mockResolvedValue({}) } as unknown as CommunitiesRepository,
      {
        getVendorById: jest.fn().mockResolvedValue({
          vendorId: 'vendor-1', ownerUserId: 'owner-1', status: 'ACTIVE', operationalStatus: 'ONLINE',
        } as unknown as VendorDdbItem),
      } as unknown as VendorsRepository,
      crews,
      staff,
      { assertPackagesExist: jest.fn().mockResolvedValue(undefined) } as unknown as CatalogEntityLookup,
      { now: () => NOW, capabilitiesRepository: capabilities, workforceRepository: { listCoverages: jest.fn().mockResolvedValue([]), loadState: jest.fn(), getSettings: jest.fn() } },
    );
  }

  beforeEach(() => {
    repository = {
      getIdempotency: jest.fn().mockResolvedValue(null),
      getProposal: jest.fn().mockResolvedValue(proposal()),
      getProposalById: jest.fn().mockResolvedValue(proposal()),
      getLedger: jest.fn().mockResolvedValue(null),
      listCommitments: jest.fn().mockResolvedValue([]),
      getCommitment: jest.fn().mockResolvedValue(null),
      getCommitmentById: jest.fn().mockResolvedValue(null),
      getCommitmentRevision: jest.fn().mockResolvedValue(null),
      listCommitmentRevisions: jest.fn().mockResolvedValue([]),
      createProposal: jest.fn().mockResolvedValue(undefined),
      transitionProposal: jest.fn().mockResolvedValue(undefined),
      acceptProposal: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<CapacityProposalsRepository>;
    crews = {
      listAllCrews: jest.fn().mockResolvedValue([crew('a'), crew('b'), crew('c')]),
    } as unknown as jest.Mocked<CrewRepository>;
    staff = {
      listMembershipsByUserId: jest.fn().mockResolvedValue([]),
      listAllStaff: jest.fn().mockResolvedValue([
        { staffId: 's1', status: 'ACTIVE' },
        { staffId: 's2', status: 'ACTIVE' },
      ] as StaffDdbItem[]),
    } as unknown as jest.Mocked<StaffRepository>;
    capabilities = {
      getCapabilities: jest.fn().mockResolvedValue({
        packages: [
          { packageId: 'pkg_car_wash', enabled: true },
          { packageId: 'pkg_interior', enabled: true },
        ],
      }),
    } as unknown as jest.Mocked<CapabilitiesRepository>;
    service = build();
  });

  const accept = (body: unknown = { crewIds: ['a'] }, key = 'key-1', user: User = 'owner') =>
    service.acceptvendorcapacityproposal(request({ user, vendorId: 'vendor-1', proposalId: 'cpr_1', body, key }));

  describe('accept', () => {
    it('activates a schemaVersion 2 commitment with revision, outbox and pool rows in one transaction', async () => {
      const result = await accept();

      const call = repository.acceptProposal.mock.calls[0][0];
      expect(call.commitment).toMatchObject({
        schemaVersion: 2,
        commitmentVersion: 1,
        quantity: 4,
        scope: { offeringId: 'pkg_car_wash' },
        window: WINDOW,
        capacityTerms: { crewIds: ['a'], supportedOfferingIds: ['pkg_car_wash', 'pkg_interior'] },
        capacitySummary: {
          crewCount: 1,
          peakDailyProductiveCrewMinutes: 480,
          totalProductiveCrewMinutes: 2400,
          advisorySellableCrewMinutes: 2160,
        },
      });
      expect(call.commitment).not.toHaveProperty('heldMinutes');
      expect(call.commitment).not.toHaveProperty('soldMinutes');
      expect(call.commitment).not.toHaveProperty('availableMinutes');
      expect(call.commitment.capacityPoolId).toMatch(/^pool_/);
      expect(call.supply?.crewIds).toEqual(['a']);
      expect(call.supply?.revision).toMatchObject({
        SK: `CAPACITY_COMMITMENT_REVISION#${call.commitment.commitmentId}#000001`,
        commitmentVersion: 1,
        previousCommitmentVersion: null,
      });
      expect(call.supply?.outbox).toMatchObject({
        eventType: 'VendorCommitmentActivated',
        status: 'pending',
        correlationId: 'corr-1',
        idempotencyKey: `VendorCommitment:${call.commitment.commitmentId}:1`,
        GSI1PK: 'CAPACITY_EVENT_PENDING',
      });
      expect(() => VendorCommitmentEventPayloadSchema.parse(call.supply?.outbox.payload)).not.toThrow();
      expect(call.supply?.poolMember.PK).toBe(`CAPACITY_POOL#${call.commitment.capacityPoolId}`);
      expect(result.data.commitment).toMatchObject({ schemaVersion: 2, commitmentVersion: 1 });
    });

    it('keeps legacy proposals on the legacy path with no supply rows', async () => {
      repository.getProposal.mockResolvedValue(proposal({ capacityTerms: undefined }));

      const result = await accept({});

      const call = repository.acceptProposal.mock.calls[0][0];
      expect(call.supply).toBeUndefined();
      expect(call.commitment.schemaVersion).toBeUndefined();
      expect(result.data.commitment?.schemaVersion).toBe(1);
      expect(staff.listAllStaff).not.toHaveBeenCalled();
    });

    it.each([
      ['no crews', {}, 'CREW_ASSIGNMENT_REQUIRED'],
      ['an unknown crew', { crewIds: ['zz'] }, 'CREW_NOT_FOUND'],
      ['too many crews for crewCount', { crewIds: ['a', 'b'] }, 'CREW_COUNT_MISMATCH'],
      ['duplicate crews', { crewIds: ['a', 'a'] }, 'DUPLICATE_CREW_ASSIGNMENT'],
    ])('rejects %s', async (_label, body, code) => {
      expect(await codeOf(accept(body))).toBe(code);
      expect(repository.acceptProposal).not.toHaveBeenCalled();
    });

    it('rejects inactive and understaffed crews', async () => {
      crews.listAllCrews.mockResolvedValue([crew('a', 'INACTIVE'), crew('b', 'ACTIVE', [])]);
      expect(await codeOf(accept({ crewIds: ['a'] }))).toBe('CREW_NOT_ACTIVE');
      expect(await codeOf(accept({ crewIds: ['b'] }, 'key-2'))).toBe('CREW_UNDERSTAFFED');
    });

    it('rejects offerings the vendor has not enabled (fail-closed without capabilities)', async () => {
      capabilities.getCapabilities.mockResolvedValueOnce({
        packages: [{ packageId: 'pkg_car_wash', enabled: true }, { packageId: 'pkg_interior', enabled: false }],
      } as never);
      expect(await codeOf(accept())).toBe('OFFERING_NOT_SUPPORTED');
      capabilities.getCapabilities.mockResolvedValueOnce(null);
      expect(await codeOf(accept(undefined, 'key-2'))).toBe('OFFERING_NOT_SUPPORTED');
    });

    it('rejects crewIds on a legacy proposal', async () => {
      repository.getProposal.mockResolvedValue(proposal({ capacityTerms: undefined }));
      expect(await codeOf(accept({ crewIds: ['a'] }))).toBe('CREW_ASSIGNMENT_NOT_SUPPORTED');
    });

    it('T06: rejects a crew already committed at overlapping times', async () => {
      repository.listCommitments.mockResolvedValue([crewCommitment('cmt_busy', ['a'])]);

      const error = await accept().catch((err) => err);

      expect(error).toBeInstanceOf(ConflictError);
      expect(error.details[0]).toMatchObject({ code: 'CREW_ASSIGNMENT_OVERLAP', crewId: 'a', conflictingCommitmentId: 'cmt_busy' });
      expect(repository.acceptProposal).not.toHaveBeenCalled();
    });

    it('T07: accepts the same crew on non-overlapping dates or hours, and ignores cancelled commitments', async () => {
      const cancelled = { ...crewCommitment('cmt_cancelled', ['a']), status: 'CANCELLED' as const };
      repository.listCommitments.mockResolvedValue([
        crewCommitment('cmt_next_week', ['a'], { startDate: '2026-11-09', endDate: '2026-11-15' }),
        crewCommitment('cmt_evening', ['a'], WINDOW, {
          workingIntervals: [{ startTime: '18:00', endTime: '21:00' }],
          breakIntervals: [],
        }),
        cancelled,
      ]);

      await expect(accept()).resolves.toBeDefined();
      expect(repository.acceptProposal).toHaveBeenCalledTimes(1);
    });

    it('T08: accepts a different crew at the same time', async () => {
      repository.listCommitments.mockResolvedValue([crewCommitment('cmt_busy', ['b'])]);
      await expect(accept({ crewIds: ['a'] })).resolves.toBeDefined();
    });

    it('maps a failed crew ACTIVE check in the transaction to 409 CREW_NOT_ACTIVE', async () => {
      repository.acceptProposal.mockRejectedValue(
        new ConditionalWriteConflictError(new Error('cancelled'), { failedTransactItemIndexes: [ACCEPT_TX.CREW_CHECKS_FROM] }),
      );
      expect(await codeOf(accept())).toBe('CREW_NOT_ACTIVE');
    });

    it('T11: a duplicate accept with a new key returns the same commitment without writing', async () => {
      const existing = crewCommitment('cmt_cpr_1', ['a']);
      repository.getProposal.mockResolvedValue(proposal({ status: 'ACCEPTED', commitmentId: 'cmt_cpr_1' }));
      repository.getCommitment.mockResolvedValue(existing);

      const result = await accept({ crewIds: ['a'] }, 'key-2');

      expect(result.data.commitment?.commitmentId).toBe('cmt_cpr_1');
      expect(repository.acceptProposal).not.toHaveBeenCalled();
      expect(await codeOf(accept({ crewIds: ['b'] }, 'key-3'))).toBe('ALREADY_ACCEPTED');
    });

    it('T18: rejects a caller who does not own or manage the vendor', async () => {
      await expect(accept(undefined, 'key-1', 'stranger')).rejects.toBeInstanceOf(ForbiddenError);
      expect(repository.acceptProposal).not.toHaveBeenCalled();
    });
  });

  describe('T10: concurrent accepts of the same crew', () => {
    /** In-memory repository enforcing the ledger condition the real transaction applies. */
    function fakeRepository() {
      let ledger: CapacityLedgerDdbItem | null = null;
      const commitments: CapacityCommitmentDdbItem[] = [];
      const proposals = new Map([
        ['cpr_1', proposal({ proposalId: 'cpr_1' })],
        ['cpr_2', proposal({ proposalId: 'cpr_2', communityId: 'com-2' })],
      ]);
      let readers = 0;
      let release: () => void = () => undefined;
      const bothRead = new Promise<void>((resolve) => { release = resolve; });
      const repo = {
        getIdempotency: async () => null,
        getProposal: async (_vendorId: string, proposalId: string) => proposals.get(proposalId) ?? null,
        getCommitment: async () => null,
        getLedger: async () => {
          const snapshot = ledger ? { ...ledger } : null;
          readers += 1;
          if (readers === 2) release();
          await bothRead;
          return snapshot;
        },
        listCommitments: async () => [...commitments],
        acceptProposal: async (input: {
          commitment: CapacityCommitmentDdbItem;
          expectedLedgerVersion: number;
        }) => {
          if ((ledger?.version ?? 0) !== input.expectedLedgerVersion) {
            throw new ConditionalWriteConflictError(new Error('cancelled'), {
              failedTransactItemIndexes: [ACCEPT_TX.LEDGER],
            });
          }
          ledger = { version: input.expectedLedgerVersion + 1 } as CapacityLedgerDdbItem;
          commitments.push(input.commitment);
        },
      };
      return { repo: repo as unknown as CapacityProposalsRepository, commitments };
    }

    it('lets at most one succeed; the loser is rejected and cannot double-book on retry', async () => {
      const { repo, commitments } = fakeRepository();
      const concurrent = build(repo);
      const acceptAs = (proposalId: string, key: string) =>
        concurrent.acceptvendorcapacityproposal(
          request({ vendorId: 'vendor-1', proposalId, body: { crewIds: ['a'] }, key }),
        );

      const results = await Promise.allSettled([acceptAs('cpr_1', 'k1'), acceptAs('cpr_2', 'k2')]);

      expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((item) => item.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(ConflictError);
      expect(rejected.reason.details[0].code).toBe('CAPACITY_CHANGED');
      expect(commitments).toHaveLength(1);

      const loser = commitments[0].proposalId === 'cpr_1' ? 'cpr_2' : 'cpr_1';
      expect(await codeOf(acceptAs(loser, 'k3'))).toBe('CREW_ASSIGNMENT_OVERLAP');
      expect(commitments).toHaveLength(1);
    });
  });

  describe('counter and ops accept', () => {
    it('stores the vendor crew selection on the counter and uses it for ops accept', async () => {
      await service.countervendorcapacityproposal(
        request({ vendorId: 'vendor-1', proposalId: 'cpr_1', body: { crewIds: ['b'] } }),
      );
      const countered = repository.transitionProposal.mock.calls[0][0].item;
      expect(countered.counter?.crewIds).toEqual(['b']);

      repository.getProposalById.mockResolvedValue(countered);
      await service.acceptcapacitycounter(request({ user: 'admin', proposalId: 'cpr_1', body: {}, key: 'ops-1' }));

      expect(repository.acceptProposal.mock.calls[0][0].commitment.capacityTerms?.crewIds).toEqual(['b']);
    });

    it('does not let ops choose crews', async () => {
      repository.getProposalById.mockResolvedValue(proposal({ status: 'COUNTERED' }));
      expect(await codeOf(service.acceptcapacitycounter(
        request({ user: 'admin', proposalId: 'cpr_1', body: { crewIds: ['a'] } }),
      ))).toBe('CREW_ASSIGNMENT_BY_VENDOR_ONLY');
    });
  });

  describe('create', () => {
    const createBody = (overrides: Record<string, unknown> = {}) => ({
      vendorId: 'vendor-1',
      communityId: 'com-1',
      packageScope: { offeringId: 'pkg_car_wash', label: 'Car wash' },
      serviceWindow: { startDate: '2026-11-02', endDate: '2026-11-08' },
      quantity: 4,
      responseDeadline: '2026-11-05T00:00:00.000Z',
      proposedPayoutRate: { amountMinor: 25000, currency: 'INR' },
      capacityTerms: { ...TERMS, supportedOfferingIds: ['pkg_interior'] },
      ...overrides,
    });

    it('derives the legacy window from the terms and puts the primary offering first', async () => {
      const result = await service.createcapacityproposal(request({ user: 'admin', body: createBody() }));

      const item = repository.createProposal.mock.calls[0][0].item;
      expect(item.serviceWindow).toEqual(WINDOW);
      expect(item.capacityTerms?.supportedOfferingIds).toEqual(['pkg_car_wash', 'pkg_interior']);
      expect(result.data.capacitySummary?.peakDailyProductiveCrewMinutes).toBe(480);
    });

    it('rejects a serviceWindow that disagrees with the terms', async () => {
      expect(await codeOf(service.createcapacityproposal(request({
        user: 'admin',
        body: createBody({
          serviceWindow: { startDate: '2026-11-02', endDate: '2026-11-08', dailyWindow: { startTime: '08:00', endTime: '18:00' } },
        }),
      })))).toBe('SERVICE_WINDOW_TERMS_MISMATCH');
    });

    it('rejects offerings the vendor has not enabled, so the proposal cannot dead-end at accept', async () => {
      capabilities.getCapabilities.mockResolvedValueOnce({ packages: [], packageIds: [] } as never);
      expect(await codeOf(service.createcapacityproposal(request({ user: 'admin', body: createBody() }))))
        .toBe('OFFERING_NOT_SUPPORTED');
      expect(repository.createProposal).not.toHaveBeenCalled();
    });

    it('rejects a draft send once the vendor no longer supports an offering', async () => {
      repository.getProposalById.mockResolvedValue(proposal({ status: 'DRAFT' }));
      capabilities.getCapabilities.mockResolvedValueOnce({
        packages: [{ packageId: 'pkg_car_wash', enabled: true }],
      } as never);
      expect(await codeOf(service.sendcapacityproposal(request({ user: 'admin', proposalId: 'cpr_1', body: {} }))))
        .toBe('OFFERING_NOT_SUPPORTED');
      expect(repository.transitionProposal).not.toHaveBeenCalled();
    });

    it('T05: rejects invalid breaks at create', async () => {
      expect(await codeOf(service.createcapacityproposal(request({
        user: 'admin',
        body: createBody({ capacityTerms: { ...TERMS, breakIntervals: [{ startTime: '19:00', endTime: '20:00' }] } }),
      })))).toBe('BREAK_OUTSIDE_WORKING_HOURS');
    });
  });

  describe('T20: revisions', () => {
    const revision: CapacityCommitmentRevisionDdbItem = {
      PK: 'VENDOR#vendor-1',
      SK: 'CAPACITY_COMMITMENT_REVISION#cmt_1#000002',
      entityType: 'CapacityCommitmentRevision',
      commitmentId: 'cmt_1',
      commitmentVersion: 2,
      vendorId: 'vendor-1',
      supply: { commitmentVersion: 2 } as CapacityCommitmentRevisionDdbItem['supply'],
      previousCommitmentVersion: 1,
      changeKinds: ['validityExtended'],
      recordedBy: 'admin-1',
      recordedAt: '2026-11-01T00:00:00.000Z',
    };
    const get = (version: string, user: User = 'owner') =>
      service.getcapacitycommitmentrevision(request({ user, params: { commitmentId: 'cmt_1', commitmentVersion: version } }));

    beforeEach(() => {
      repository.getCommitmentById.mockResolvedValue(crewCommitment('cmt_1', ['a']));
      repository.getCommitmentRevision.mockResolvedValue(revision);
    });

    it('returns the stored immutable revision without table keys', async () => {
      const result = await get('2');

      expect(repository.getCommitmentRevision).toHaveBeenCalledWith('vendor-1', 'cmt_1', 2);
      expect(result.data).toMatchObject({ commitmentId: 'cmt_1', commitmentVersion: 2, changeKinds: ['validityExtended'] });
      expect(result.data).not.toHaveProperty('PK');
    });

    it('validates the version, 404s missing or legacy revisions, and authorizes the vendor', async () => {
      await expect(get('0')).rejects.toBeInstanceOf(ValidationError);
      await expect(get('abc')).rejects.toBeInstanceOf(ValidationError);
      repository.getCommitmentRevision.mockResolvedValueOnce(null);
      await expect(get('9')).rejects.toBeInstanceOf(NotFoundError);
      await expect(get('2', 'stranger')).rejects.toBeInstanceOf(ForbiddenError);
      repository.getCommitmentById.mockResolvedValue({ ...crewCommitment('cmt_1', ['a']), schemaVersion: undefined });
      await expect(get('1')).rejects.toBeInstanceOf(NotFoundError);
    });

    it('lists revisions for crew-minute commitments and none for legacy ones', async () => {
      repository.listCommitmentRevisions.mockResolvedValue([revision]);
      const list = await service.listcapacitycommitmentrevisions(request({ params: { commitmentId: 'cmt_1' } }));
      expect(list.data.items).toHaveLength(1);

      repository.getCommitmentById.mockResolvedValue({ ...crewCommitment('cmt_1', ['a']), schemaVersion: undefined });
      const legacy = await service.listcapacitycommitmentrevisions(request({ params: { commitmentId: 'cmt_1' } }));
      expect(legacy.data.items).toEqual([]);
    });
  });
});
