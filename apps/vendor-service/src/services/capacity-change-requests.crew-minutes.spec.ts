import { ConditionalWriteConflictError, LambdaRequest, ValidationError } from '@api-hub/utils';
import { VendorCommitmentEventPayloadSchema } from '@api-hub/event-platform';

import { CapacityChangeRequestDdbItem, reductionValidatorWithInventory } from '../domain/capacity-change';
import { CapacityCommitmentDdbItem } from '../domain/capacity-commitment';
import { CAPACITY_UNIT, CrewCapacityTerms, calculateCommittedCapacity } from '../domain/crew-capacity';
import {
  CHANGE_APPROVE_TX,
  CapacityChangeRequestsRepository,
} from '../repositories/capacity-change-requests.repository';
import { CapacityChangeRequestsService } from './capacity-change-requests.service';

const NOW = new Date('2026-11-01T08:00:00.000Z');

const TERMS: CrewCapacityTerms & { crewIds: string[] } = {
  capacityUnit: CAPACITY_UNIT.CREW_MINUTES,
  timezone: 'Asia/Kolkata',
  workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'],
  workingIntervals: [{ startTime: '09:00', endTime: '18:00' }],
  breakIntervals: [{ startTime: '13:00', endTime: '14:00' }],
  supportedOfferingIds: ['pkg_car_wash', 'pkg_interior'],
  operationalBufferPercent: 0,
  crewIds: ['a'],
  crewCount: 1,
};
const RANGE = { effectiveFrom: '2026-11-02', effectiveTo: '2026-11-08' };

function crewCommitment(overrides: Partial<CapacityCommitmentDdbItem> = {}): Record<string, unknown> {
  return {
    PK: 'VENDOR#vendor-1',
    SK: 'CAPACITY_COMMITMENT#cmt-1',
    commitmentId: 'cmt-1',
    proposalId: 'cpr-1',
    vendorId: 'vendor-1',
    communityId: 'com-1',
    scope: { offeringId: 'pkg_car_wash', label: 'Car wash' },
    window: {
      startDate: RANGE.effectiveFrom,
      endDate: RANGE.effectiveTo,
      dailyWindow: { startTime: '09:00', endTime: '18:00' },
      daysOfWeek: TERMS.workingDays,
    },
    quantity: 4,
    rate: { amountMinor: 25000, currency: 'INR' },
    status: 'ACTIVE',
    reservedSoldQuantity: 0,
    claimedPeriodQuantity: 0,
    createdBy: 'admin-1',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    entityType: 'CapacityCommitment',
    schemaVersion: 2,
    commitmentVersion: 1,
    capacityPoolId: 'pool_abc',
    capacityTerms: TERMS,
    capacitySummary: calculateCommittedCapacity(TERMS, RANGE),
    ...overrides,
  };
}

function req(input: { admin?: boolean; body?: unknown; path?: Record<string, string>; key?: string }): LambdaRequest {
  const userId = input.admin ? 'admin-1' : 'owner-1';
  const roles = input.admin ? ['admin'] : [];
  return {
    body: input.body,
    pathParameters: input.path ?? {},
    params: {},
    context: {
      correlationId: 'corr-9',
      authContext: { identityId: 'identity-1', userId, roles, permissions: [], claims: {} },
    },
    event: { headers: { 'Idempotency-Key': input.key ?? 'k-1' } },
  } as unknown as LambdaRequest;
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    const err = error as { code?: string; details?: Array<{ code?: string }> };
    return err.details?.[0]?.code ?? err.code ?? (error as Error).constructor.name;
  }
  return undefined;
}

describe('CapacityChangeRequestsService: crew-minute commitments', () => {
  let requests: Map<string, CapacityChangeRequestDdbItem>;
  let commitment: Record<string, unknown>;
  let others: Record<string, unknown>[];
  let repo: jest.Mocked<CapacityChangeRequestsRepository>;
  let guard: { assertCrewsAssignable: jest.Mock; assertOfferingsSupported: jest.Mock; assertClearOfTeamCoverage: jest.Mock };
  let reservationsAtRisk: jest.Mock;
  let service: CapacityChangeRequestsService;

  beforeEach(() => {
    requests = new Map();
    commitment = crewCommitment();
    others = [];
    repo = {
      getIdempotency: jest.fn().mockResolvedValue(null),
      createRequest: jest.fn(async ({ item }) => {
        requests.set(item.requestId, item);
        commitment = { ...commitment, status: 'CHANGE_PENDING', pendingChangeRequestId: item.requestId };
      }),
      getRequest: jest.fn(async (_v: string, id: string) => requests.get(id) ?? null),
      getRequestById: jest.fn(async (id: string) => requests.get(id) ?? null),
      approve: jest.fn(async (input) => {
        requests.set(input.item.requestId, input.item);
        commitment = { ...commitment, ...(input.supply?.next ?? {}), quantity: input.newQuantity, status: input.newStatus };
        delete commitment.pendingChangeRequestId;
      }),
      reject: jest.fn(async ({ item }) => {
        requests.set(item.requestId, item);
        commitment = { ...commitment, status: item.commitmentStatusBefore };
        delete commitment.pendingChangeRequestId;
      }),
    } as unknown as jest.Mocked<CapacityChangeRequestsRepository>;
    guard = {
      assertCrewsAssignable: jest.fn().mockResolvedValue(undefined),
      assertOfferingsSupported: jest.fn().mockResolvedValue(undefined),
      assertClearOfTeamCoverage: jest.fn().mockResolvedValue(undefined),
    };
    reservationsAtRisk = jest.fn().mockResolvedValue(false);
    service = new CapacityChangeRequestsService(
      repo,
      {
        getCommitment: jest.fn(async () => commitment),
        getLedger: jest.fn().mockResolvedValue({ version: 3 }),
        listCommitments: jest.fn(async () => [commitment, ...others]),
      } as never,
      { getVendorById: jest.fn().mockResolvedValue({ vendorId: 'vendor-1', ownerUserId: 'owner-1' }) } as never,
      { listAllCrews: jest.fn().mockResolvedValue([{ status: 'ACTIVE' }, { status: 'ACTIVE' }, { status: 'ACTIVE' }]) } as never,
      () => NOW,
      guard,
      reductionValidatorWithInventory({ reservationsAtRisk }),
    );
  });

  const create = (body: Record<string, unknown>, key = 'k-1') => service.create(req({
    path: { vendorId: 'vendor-1' },
    body: { commitmentId: 'cmt-1', reason: 'Schedule update', ...body },
    key,
  }));
  const approve = (requestId: string, body: unknown = {}) =>
    service.approve(req({ admin: true, body, path: { requestId } }));
  const approveCall = () => repo.approve.mock.calls[0][0];

  it('T12: an extension stays pending, then writes version 2 with a revision and an Updated event', async () => {
    const created = await create({ requestedEffectiveTo: '2026-11-15' });

    expect(created).toMatchObject({
      status: 'PENDING',
      requestedEffectiveTo: '2026-11-15',
      requestedQuantity: 4,
      commitmentVersionAtRequest: 1,
      changeKinds: ['validityExtended'],
      reducesSupply: false,
    });
    expect(commitment).toMatchObject({ status: 'CHANGE_PENDING', commitmentVersion: 1 });

    await approve(created.requestId);

    const call = approveCall();
    expect(call.newStatus).toBe('ACTIVE');
    expect(call.expectedClaimedQuantity).toBeUndefined();
    expect(call.supply?.expectedCommitmentVersion).toBe(1);
    expect(call.supply?.next).toMatchObject({
      commitmentVersion: 2,
      capacityPoolId: 'pool_abc',
      window: { startDate: '2026-11-02', endDate: '2026-11-15' },
      capacitySummary: { totalProductiveCrewMinutes: 4800 },
    });
    expect(call.supply?.write.revision.SK).toBe('CAPACITY_COMMITMENT_REVISION#cmt-1#000002');
    expect(call.supply?.write.outbox).toMatchObject({
      eventType: 'VendorCommitmentUpdated',
      correlationId: 'corr-9',
      idempotencyKey: 'VendorCommitment:cmt-1:2',
      payload: { previousCommitmentVersion: 1, changeKinds: ['validityExtended'], changeRequestId: created.requestId },
    });
    expect(() => VendorCommitmentEventPayloadSchema.parse(call.supply?.write.outbox.payload)).not.toThrow();
    expect(call.supply?.write.crewIds).toEqual(['a']);
  });

  it('T13: a reduction with claimed obligations is held until an explicit coverage decision', async () => {
    commitment = crewCommitment({ claimedPeriodQuantity: 3 });
    const created = await create({ requestedTerms: { workingIntervals: [{ startTime: '09:00', endTime: '17:00' }] } });
    expect(created).toMatchObject({ changeKinds: ['hoursReduced'], reducesSupply: true });

    expect(await codeOf(approve(created.requestId))).toBe('REPLACEMENT_COVERAGE_REQUIRED');
    expect(repo.approve).not.toHaveBeenCalled();
    expect(commitment).toMatchObject({ status: 'CHANGE_PENDING', commitmentVersion: 1 });
    expect(await codeOf(approve(created.requestId, { replacementCoverageDecision: { decision: 'REJECT' } })))
      .toBe('REPLACEMENT_COVERAGE_REJECTED');

    await approve(created.requestId, { replacementCoverageDecision: { decision: 'BLOCK_SALES' } });

    const call = approveCall();
    expect(call).toMatchObject({ newStatus: 'REDUCED', salesBlocked: true, expectedClaimedQuantity: 3, expectedSoldQuantity: 0 });
    expect(call.supply?.next.capacitySummary.peakDailyProductiveCrewMinutes).toBe(420);
    expect(requests.get(created.requestId)).toMatchObject({
      replacementCoverageDecision: { decision: 'BLOCK_SALES' },
      claimedQuantityAtDecision: 3,
    });
  });

  it('a reduction that touches visits sold from the V2 inventory needs a coverage decision too', async () => {
    reservationsAtRisk.mockResolvedValue(true);
    const created = await create({ requestedTerms: { workingIntervals: [{ startTime: '09:00', endTime: '17:00' }] } });
    expect(await codeOf(approve(created.requestId))).toBe('REPLACEMENT_COVERAGE_REQUIRED');
    expect(reservationsAtRisk).toHaveBeenCalledWith(expect.objectContaining({
      commitmentId: 'cmt-1',
      workingIntervals: [{ startTime: '09:00', endTime: '17:00' }],
    }));
    await approve(created.requestId, { replacementCoverageDecision: { decision: 'BLOCK_SALES' } });
    expect(approveCall()).toMatchObject({ newStatus: 'REDUCED', salesBlocked: true });
  });

  it('applies a reduction without obligations as REDUCED', async () => {
    const created = await create({ requestedTerms: { workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY'] } });
    await approve(created.requestId);
    expect(approveCall()).toMatchObject({ newStatus: 'REDUCED', salesBlocked: false, expectedClaimedQuantity: 0 });
  });

  it('a temporary exception (holiday) is classified and gated like any reduction', async () => {
    commitment = crewCommitment({ reservedSoldQuantity: 2 });
    const created = await create({ requestedTerms: { exceptions: [{ date: '2026-11-04', workingIntervals: [], note: 'Festival' }] } });
    expect(created.changeKinds).toEqual(['exceptionsChanged']);
    expect(await codeOf(approve(created.requestId))).toBe('REPLACEMENT_COVERAGE_REQUIRED');
  });

  it('adding a crew re-checks the crews and rejects a crew committed elsewhere at overlapping times', async () => {
    others = [crewCommitment({
      commitmentId: 'cmt-2',
      SK: 'CAPACITY_COMMITMENT#cmt-2',
      communityId: 'com-2',
      capacityTerms: { ...TERMS, crewIds: ['b'] },
    })];
    const created = await create({ requestedTerms: { crewIds: ['a', 'b'] } });
    expect(created.changeKinds).toEqual(['crewsAdded']);

    expect(await codeOf(approve(created.requestId))).toBe('CREW_ASSIGNMENT_OVERLAP');
    expect(guard.assertCrewsAssignable).toHaveBeenCalledWith('vendor-1', ['a', 'b']);
    expect(repo.approve).not.toHaveBeenCalled();
  });

  it('adding an offering checks only the new offering; removing the primary offering is refused', async () => {
    const created = await create({ requestedTerms: { supportedOfferingIds: ['pkg_car_wash', 'pkg_interior', 'pkg_polish'] } });
    await approve(created.requestId);
    expect(guard.assertOfferingsSupported).toHaveBeenCalledWith('vendor-1', ['pkg_polish']);

    commitment = crewCommitment();
    expect(await codeOf(create({ requestedTerms: { supportedOfferingIds: ['pkg_interior'] } }, 'k-2')))
      .toBe('PRIMARY_OFFERING_REQUIRED');
  });

  it('cancellation needs a coverage decision when obligations exist and emits a Cancelled event', async () => {
    commitment = crewCommitment({ reservedSoldQuantity: 1 });
    const created = await create({ cancel: true });
    expect(created).toMatchObject({ cancel: true, changeKinds: ['cancelled'], requestedQuantity: 4 });

    expect(await codeOf(approve(created.requestId))).toBe('REPLACEMENT_COVERAGE_REQUIRED');
    await approve(created.requestId, { replacementCoverageDecision: { decision: 'COVERED_ELSEWHERE' } });

    const call = approveCall();
    expect(call.newStatus).toBe('CANCELLED');
    expect(call.newQuantity).toBe(4);
    expect(call.supply?.write.outbox.eventType).toBe('VendorCommitmentCancelled');
    expect(call.supply?.write.crewIds).toEqual([]);
    expect(guard.assertCrewsAssignable).not.toHaveBeenCalled();
  });

  it('maps a failed crew ACTIVE check to 409 CREW_NOT_ACTIVE', async () => {
    const created = await create({ requestedEffectiveTo: '2026-11-15' });
    repo.approve.mockRejectedValueOnce(new ConditionalWriteConflictError(new Error('x'), {
      failedTransactItemIndexes: [CHANGE_APPROVE_TX.CREW_CHECKS_FROM],
    }));
    expect(await codeOf(approve(created.requestId))).toBe('CREW_NOT_ACTIVE');
  });

  it('rejection restores the commitment without a new version', async () => {
    const created = await create({ requestedEffectiveTo: '2026-11-15' });
    await service.reject(req({ admin: true, body: { reason: 'Not needed' }, path: { requestId: created.requestId } }));
    expect(commitment).toMatchObject({ status: 'ACTIVE', commitmentVersion: 1 });
    expect(repo.approve).not.toHaveBeenCalled();
  });

  it('refuses terms changes on legacy commitments and no-op terms changes', async () => {
    commitment = crewCommitment({ schemaVersion: undefined, capacityTerms: undefined });
    expect(await codeOf(create({ requestedEffectiveTo: '2026-11-15' }))).toBe('TERMS_CHANGE_NOT_SUPPORTED');

    commitment = crewCommitment();
    await expect(create({ requestedTerms: { workingDays: TERMS.workingDays } }, 'k-2')).rejects.toBeInstanceOf(ValidationError);
  });

  it('T19: rejects invalid terms in a change request', async () => {
    expect(await codeOf(create({
      requestedTerms: { breakIntervals: [{ startTime: '12:00', endTime: '13:00' }, { startTime: '12:30', endTime: '13:30' }] },
    }))).toBe('OVERLAPPING_BREAKS');
    expect(await codeOf(create({ requestedEffectiveTo: '2026-10-01' }, 'k-2'))).toBe('INVALID_EFFECTIVE_RANGE');
  });
});
