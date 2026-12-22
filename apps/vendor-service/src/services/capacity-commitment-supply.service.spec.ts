import { BaseError } from '@api-hub/utils';

import { CapacityCommitmentDdbItem } from '../domain/capacity-commitment';
import { CapacityCommitmentRevisionDdbItem, toCommitmentSupply, CrewMinuteCommitment } from '../domain/commitment-supply';
import { calculateCommittedCapacity, capacityPoolIdFor, CrewCapacityTerms } from '../domain/crew-capacity';
import { CapacityProposalsRepository } from '../repositories/capacity-proposals.repository';
import { CapacityCommitmentLookupService } from './capacity-commitment-lookup.service';
import { CapacityCommitmentSupplyService } from './capacity-commitment-supply.service';
import { SoldCapacityService } from './sold-capacity.service';

const window = {
  startDate: '2026-11-02',
  endDate: '2026-11-06',
  dailyWindow: { startTime: '09:00', endTime: '18:00' },
  daysOfWeek: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'] as const,
};

function legacyCommitment(overrides: Partial<CapacityCommitmentDdbItem> = {}): CapacityCommitmentDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: 'CAPACITY_COMMITMENT#cmt_legacy',
    commitmentId: 'cmt_legacy',
    proposalId: 'cpr_legacy',
    vendorId: 'vendor-1',
    communityId: 'com-1',
    scope: { offeringId: 'pkg_wash', label: 'Car wash' },
    window: { ...window, daysOfWeek: [...window.daysOfWeek] },
    quantity: 10,
    rate: { amountMinor: 1000, currency: 'INR' },
    status: 'ACTIVE',
    reservedSoldQuantity: 0,
    claimedPeriodQuantity: 0,
    createdBy: 'admin-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    entityType: 'CapacityCommitment',
    ...overrides,
  };
}

const terms: CrewCapacityTerms = {
  capacityUnit: 'crewMinutes',
  timezone: 'Asia/Kolkata',
  workingDays: [...window.daysOfWeek],
  workingIntervals: [{ startTime: '09:00', endTime: '18:00' }],
  breakIntervals: [{ startTime: '13:00', endTime: '14:00' }],
  supportedOfferingIds: ['pkg_wash'],
  operationalBufferPercent: 0,
  crewIds: ['crew-a'],
  crewSchedules: [],
  exceptions: [],
};

function crewMinuteCommitment(overrides: Partial<CapacityCommitmentDdbItem> = {}): CrewMinuteCommitment {
  return {
    ...legacyCommitment({ commitmentId: 'cmt_v2', SK: 'CAPACITY_COMMITMENT#cmt_v2', proposalId: 'cpr_v2' }),
    schemaVersion: 2,
    commitmentVersion: 2,
    capacityPoolId: capacityPoolIdFor({ vendorId: 'vendor-1', communityId: 'com-1', crewIds: ['crew-a'] }),
    capacityTerms: terms,
    capacitySummary: calculateCommittedCapacity(terms, { effectiveFrom: window.startDate, effectiveTo: window.endDate }),
    ...overrides,
  } as CrewMinuteCommitment;
}

describe('CapacityCommitmentSupplyService', () => {
  let repository: jest.Mocked<CapacityProposalsRepository>;
  let service: CapacityCommitmentSupplyService;

  beforeEach(() => {
    repository = {
      getCommitmentById: jest.fn(),
      getCommitment: jest.fn(),
      getCommitmentRevision: jest.fn().mockResolvedValue(null),
      listPoolMembers: jest.fn().mockResolvedValue([]),
      listCommitments: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<CapacityProposalsRepository>;
    service = new CapacityCommitmentSupplyService(repository);
  });

  it('returns current crew-minute supply with the legacy facts alongside', async () => {
    const item = crewMinuteCommitment();
    repository.getCommitmentById.mockResolvedValue(item);

    const [entry] = await service.read(service.parseQuery({ commitmentId: 'cmt_v2' }));

    expect(entry.schemaVersion).toBe(2);
    expect(entry.supply).toEqual(toCommitmentSupply(item));
    expect(entry.supply?.capacitySummary.productiveCrewMinutesByDay.MONDAY).toBe(480);
    expect(entry.legacy).toMatchObject({ commitmentId: 'cmt_v2', quantity: 10, holdsCapacity: true });
  });

  it('T16: legacy commitments return schemaVersion 1, no crew-minute supply, unchanged facts', async () => {
    repository.getCommitmentById.mockResolvedValue(legacyCommitment());

    const [entry] = await service.read({ commitmentId: 'cmt_legacy' });

    expect(entry).toEqual({
      commitmentId: 'cmt_legacy',
      schemaVersion: 1,
      supply: null,
      legacy: {
        commitmentId: 'cmt_legacy',
        vendorId: 'vendor-1',
        communityId: 'com-1',
        status: 'ACTIVE',
        quantity: 10,
        scope: { offeringId: 'pkg_wash', label: 'Car wash' },
        window: legacyCommitment().window,
        holdsCapacity: true,
      },
    });
    expect(repository.getCommitmentRevision).not.toHaveBeenCalled();
  });

  it('T16: lookupCapacityCommitments returns the same legacy shape for v1 and v2 rows', async () => {
    repository.getCommitmentById.mockImplementation(async (id: string) =>
      id === 'cmt_v2' ? crewMinuteCommitment() : legacyCommitment(),
    );
    const lookup = new CapacityCommitmentLookupService(repository);

    const facts = await lookup.lookup(['cmt_legacy', 'cmt_v2']);

    const keys = facts.map((fact) => Object.keys(fact).sort());
    expect(keys[0]).toEqual(keys[1]);
    expect(facts[1]).not.toHaveProperty('capacityTerms');
    expect(facts[1]).not.toHaveProperty('schemaVersion');
  });

  it('reads an immutable revision when commitmentVersion is given', async () => {
    const item = crewMinuteCommitment();
    repository.getCommitmentById.mockResolvedValue(item);
    const revisionSupply = { ...toCommitmentSupply(item), commitmentVersion: 1, effectiveTo: '2026-11-04' };
    repository.getCommitmentRevision.mockResolvedValue({ supply: revisionSupply } as CapacityCommitmentRevisionDdbItem);

    const [entry] = await service.read(service.parseQuery({ commitmentId: 'cmt_v2', commitmentVersion: 1 }));

    expect(repository.getCommitmentRevision).toHaveBeenCalledWith('vendor-1', 'cmt_v2', 1);
    expect(entry.supply).toBe(revisionSupply);
  });

  it('returns nothing for an unknown version or commitment', async () => {
    repository.getCommitmentById.mockResolvedValueOnce(crewMinuteCommitment()).mockResolvedValueOnce(null);

    await expect(service.read({ commitmentId: 'cmt_v2', commitmentVersion: 9 })).resolves.toEqual([]);
    await expect(service.read({ commitmentId: 'cmt_missing' })).resolves.toEqual([]);
  });

  it('resolves pool members to their current supply', async () => {
    const item = crewMinuteCommitment();
    repository.listPoolMembers.mockResolvedValue([
      { vendorId: 'vendor-1', commitmentId: 'cmt_v2' },
      { vendorId: 'vendor-1', commitmentId: 'cmt_gone' },
    ] as Awaited<ReturnType<CapacityProposalsRepository['listPoolMembers']>>);
    repository.getCommitment.mockImplementation(async (_vendorId: string, id: string) => (id === 'cmt_v2' ? item : null));

    const entries = await service.read({ capacityPoolId: item.capacityPoolId });

    expect(entries.map((entry) => entry.commitmentId)).toEqual(['cmt_v2']);
  });

  it.each([
    [{}, 'Provide exactly one'],
    [{ commitmentId: 'a', vendorId: 'b' }, 'Provide exactly one'],
    [{ commitmentId: 'cmt_1', commitmentVersion: 0 }, 'commitmentVersion'],
    [{ commitmentId: 'cmt_1', commitmentVersion: '2' }, 'commitmentVersion'],
    [{ capacityPoolId: '../x' }, 'capacityPoolId'],
  ])('rejects invalid query %j', (query, message) => {
    expect(() => service.parseQuery(query)).toThrow(BaseError);
    expect(() => service.parseQuery(query)).toThrow(message);
  });
});

describe('T17: legacy sold-capacity on crew-minute commitments', () => {
  const input = {
    vendorId: 'vendor-1',
    communityId: 'com-1',
    offeringId: 'pkg_wash',
    demandQuantity: 4,
    planId: 'plan_1',
    expiresAt: '2026-11-01T01:00:00.000Z',
  };

  async function holdAgainst(item: CapacityCommitmentDdbItem) {
    const repository = {
      getSoldCapacityReservation: jest.fn().mockResolvedValue(null),
      listCommitments: jest.fn().mockResolvedValue([item]),
      reserveSoldCapacity: jest.fn().mockResolvedValue(undefined),
      getCommitment: jest.fn().mockResolvedValue(item),
    } as unknown as jest.Mocked<CapacityProposalsRepository>;
    const result = await new SoldCapacityService(repository).holdPlanCapacity(input);
    return { result, call: repository.reserveSoldCapacity.mock.calls[0]?.[0] };
  }

  it('holds exactly as it does for the equivalent legacy row', async () => {
    const legacy = await holdAgainst(legacyCommitment({ commitmentId: 'cmt_x', SK: 'CAPACITY_COMMITMENT#cmt_x' }));
    const v2 = await holdAgainst(crewMinuteCommitment({ commitmentId: 'cmt_x', SK: 'CAPACITY_COMMITMENT#cmt_x' }));

    expect(v2.result).toEqual(legacy.result);
    expect(v2.call).toEqual(legacy.call);
    expect(v2.call).toBeDefined();
  });
});
