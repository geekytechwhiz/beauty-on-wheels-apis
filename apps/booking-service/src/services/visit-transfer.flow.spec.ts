/**
 * Allocation-aware reassignment / reschedule against DynamoDB Local (real Booking
 * repositories, conditional writes and transactions). Availability is an
 * in-memory model of transferReservationAllocation: idempotent on transferId,
 * atomic, and able to fail before or after applying.
 *
 *   BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest visit-transfer.flow
 */
import type { LambdaRequest } from '@api-hub/utils';

import type { CapacityAllocationTransfer, CapacityAllocationTransferRequest, CapacityTransferTargets } from '../integrations/capacity-reservation.client';
import type { PackageVisitRecord } from '../types/package-visit.types';
import type * as PlansRepoModule from '../repositories/customer-plans.repository';
import type * as TransfersRepoModule from '../repositories/visit-transfers.repository';
import type * as ServiceModule from './visit-transfer.service';
import type * as ClientModule from '../integrations/capacity-reservation.client';
import type * as CrewAssignmentsModule from './crew-assignments.service';

const endpoint = process.env.BOOKING_DYNAMODB_LOCAL_ENDPOINT;
const describeLocal = endpoint ? describe : describe.skip;
const TABLE = `booking-p84-${process.pid}-${Date.now()}`;

if (endpoint) {
  process.env.AWS_ENDPOINT_URL_DYNAMODB = endpoint;
  process.env.AWS_REGION = 'ap-south-1';
  process.env.AWS_ACCESS_KEY_ID = 'local';
  process.env.AWS_SECRET_ACCESS_KEY = 'local';
  process.env.DYNAMODB_TABLE_NAME = TABLE;
  process.env.STAGE = 'dev';
}

type Mode = 'ok' | 'reject' | 'unknownBefore' | 'unknownAfter';

/** Availability's transfer contract: one move per transferId, all-or-nothing. */
class FakeTransfers {
  mode: Mode = 'ok';
  readonly applied = new Map<string, CapacityAllocationTransfer>();
  readonly crewOf = new Map<string, { crewId: string; date: string }>();
  calls = 0;
  freeCrews = new Set(['crew-b', 'crew-c']);

  constructor(private readonly client: typeof ClientModule) {}

  seed(reservationId: string, ordinal: number, crewId: string, date: string) {
    this.crewOf.set(`${reservationId}#${ordinal}`, { crewId, date });
  }

  async transferAllocation(input: CapacityAllocationTransferRequest): Promise<CapacityAllocationTransfer> {
    this.calls += 1;
    const prior = this.applied.get(input.transferId);
    if (prior) return { ...prior, idempotent: true };
    if (this.mode === 'reject') {
      throw new this.client.CapacityReservationRejectedError({ code: 'ALLOCATION_TRANSFER_NOT_FEASIBLE', message: 'no capacity', statusCode: 409, retryable: false });
    }
    if (this.mode === 'unknownBefore') throw new this.client.CapacityOutcomeUnknownError('transferAllocation');
    const key = `${input.reservationId}#${input.ordinal}`;
    const source = this.crewOf.get(key)!;
    const date = input.targetDate ?? source.date;
    const result: CapacityAllocationTransfer = {
      transferId: input.transferId,
      reservationId: input.reservationId,
      ordinal: input.ordinal,
      fromBucket: { capacityPoolId: 'pool-1', date: source.date, crewId: source.crewId, blockId: '0900-1300' },
      toBucket: { capacityPoolId: 'pool-1', date, crewId: input.targetCrewId, blockId: '0900-1300' },
      crewMinutes: 45,
      recordedAt: '2027-01-04T00:30:00.000Z',
      idempotent: false,
    };
    this.applied.set(input.transferId, result);
    this.crewOf.set(key, { crewId: input.targetCrewId, date });
    if (this.mode === 'unknownAfter') throw new this.client.CapacityOutcomeUnknownError('transferAllocation');
    return result;
  }

  async listTransferTargets(input: { reservationId: string; ordinal: number; targetDate?: string }): Promise<CapacityTransferTargets> {
    const source = this.crewOf.get(`${input.reservationId}#${input.ordinal}`)!;
    const date = input.targetDate ?? source.date;
    return {
      reservationId: input.reservationId,
      ordinal: input.ordinal,
      capacityPoolId: 'pool-1',
      source: { crewId: source.crewId, blockId: '0900-1300', date: source.date },
      date,
      crewMinutes: 45,
      targets: [...this.freeCrews].map((crewId) => ({ crewId, blockId: '0900-1300', date, localStartTime: '09:00', localEndTime: '13:00', freeMinutes: 120 })),
    };
  }
}

const crew = (crewId: string, vendorId = 'vendor-1', status = 'ACTIVE', staff = 2) => ({
  crewId,
  vendorId,
  name: crewId,
  vanLabel: `van-${crewId}`,
  status,
  staff: Array.from({ length: staff }, (_, index) => ({ staffId: `${crewId}-s${index}`, status: 'ACTIVE' })),
});

describeLocal('visit allocation transfer on DynamoDB Local', () => {
  let plansModule: typeof PlansRepoModule;
  let transfersModule: typeof TransfersRepoModule;
  let serviceModule: typeof ServiceModule;
  let clientModule: typeof ClientModule;
  let crewAssignmentsModule: typeof CrewAssignmentsModule;

  let plans: PlansRepoModule.CustomerPlansRepository;
  let transfersRepo: TransfersRepoModule.VisitTransfersRepository;
  let capacity: FakeTransfers;
  let service: ServiceModule.VisitTransferService;
  let access: { getOperationalAccess: jest.Mock };
  let crews: { listCrews: jest.Mock };
  const clock = { now: new Date('2027-01-04T00:30:00.000Z') };
  let seq = 0;

  beforeAll(async () => {
    // eslint-disable-next-line mvrx/no-direct-dynamodb
    const { DynamoDBClient, CreateTableCommand, waitUntilTableExists } = await import('@aws-sdk/client-dynamodb');
    // eslint-disable-next-line mvrx/no-direct-dynamodb
    const client = new DynamoDBClient({ endpoint, region: 'ap-south-1', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } });
    const gsi = (n: number) => ({
      IndexName: `GSI${n}`,
      KeySchema: [{ AttributeName: `GSI${n}PK`, KeyType: 'HASH' as const }, { AttributeName: `GSI${n}SK`, KeyType: 'RANGE' as const }],
      Projection: { ProjectionType: 'ALL' as const },
    });
    // eslint-disable-next-line mvrx/no-direct-dynamodb
    await client.send(new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK', 'GSI3PK', 'GSI3SK', 'GSI4PK', 'GSI4SK']
        .map((name) => ({ AttributeName: name, AttributeType: 'S' as const })),
      KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
      GlobalSecondaryIndexes: [gsi(1), gsi(2), gsi(3), gsi(4)],
    }));
    await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: TABLE });
    plansModule = await import('../repositories/customer-plans.repository');
    transfersModule = await import('../repositories/visit-transfers.repository');
    serviceModule = await import('./visit-transfer.service');
    clientModule = await import('../integrations/capacity-reservation.client');
    crewAssignmentsModule = await import('./crew-assignments.service');
  });

  beforeEach(() => {
    clock.now = new Date('2027-01-04T00:30:00.000Z');
    plans = new plansModule.CustomerPlansRepository();
    transfersRepo = new transfersModule.VisitTransfersRepository();
    capacity = new FakeTransfers(clientModule);
    access = {
      getOperationalAccess: jest.fn(async (userId: string) => {
        if (userId === 'owner-1') return { role: 'owner', vendorId: 'vendor-1', active: true };
        if (userId === 'owner-2') return { role: 'owner', vendorId: 'vendor-2', active: true };
        return { role: 'staff', vendorId: 'vendor-1', staffId: 'staff-1', active: true };
      }),
    };
    crews = { listCrews: jest.fn(async () => [crew('crew-a'), crew('crew-b'), crew('crew-c'), crew('crew-small', 'vendor-1', 'ACTIVE', 0), crew('crew-off', 'vendor-1', 'INACTIVE')]) };
    service = new serviceModule.VisitTransferService(
      plans,
      transfersRepo,
      () => capacity as unknown as ClientModule.CapacityReservationGateway,
      access,
      crews as never,
      () => clock.now,
      { maxShiftDays: 7, maxAttempts: 3 },
    );
  });

  async function seedVisit(overrides: Partial<PackageVisitRecord> = {}): Promise<PackageVisitRecord> {
    seq += 1;
    const visit: PackageVisitRecord = {
      visitId: `VI-p84-${process.pid}-${seq}`,
      planId: `PL-p84-${process.pid}-${seq}`,
      customerId: 'customer-1',
      vendorId: 'vendor-1',
      communityId: 'community-1',
      visitWindowId: 'morning',
      serviceId: 'exterior-wash',
      serviceName: 'Exterior',
      sequence: 1,
      ordinal: 1,
      status: 'SCHEDULED',
      serviceDate: '2027-01-06',
      scheduleStartDate: '2027-01-06',
      scheduleEndDate: '2027-01-06',
      assignmentStatus: 'ASSIGNED',
      crewAssignment: { crewId: 'crew-a', assignedAt: '2027-01-03T00:00:00.000Z', assignedBy: 'owner-1', assignedStaffIds: ['crew-a-s0', 'crew-a-s1'] },
      durationMinutes: 45,
      scheduleHistory: [],
      entitlementConsumed: false,
      version: 1,
      createdAt: '2027-01-03T00:00:00.000Z',
      updatedAt: '2027-01-03T00:00:00.000Z',
      capacityEngine: 'v2',
      entitlementStatus: 'paid',
      allocatedCrewId: 'crew-a',
      capacityPoolId: 'pool-1',
      reservationId: `rsv-${seq}`,
      manifestId: `manifest-${seq}`,
      occurrenceId: `occ-${seq}`,
      allocationLineId: `manifest-${seq}#1`,
      billingCycle: 1,
      ...overrides,
    };
    await plans.createVisitsIfAbsent([visit]);
    if (visit.reservationId) capacity.seed(visit.reservationId, visit.ordinal, visit.allocatedCrewId ?? 'crew-a', visit.serviceDate!);
    return visit;
  }

  function request(input: { visitId: string; user?: string; vendorId?: string; key?: string; body?: unknown; route?: string; query?: Record<string, string>; operationId?: string }): LambdaRequest {
    return {
      body: input.body ?? {},
      pathParameters: { vendorId: input.vendorId ?? 'vendor-1', visitId: input.visitId, ...(input.operationId ? { operationId: input.operationId } : {}) },
      params: input.query ?? {},
      context: { authContext: { userId: input.user ?? 'owner-1', roles: ['vendor_owner'], permissions: [], claims: {} } },
      event: { headers: input.key === undefined ? { 'Idempotency-Key': 'key-1' } : input.key ? { 'Idempotency-Key': input.key } : {} },
    } as unknown as LambdaRequest;
  }

  async function reload(visit: PackageVisitRecord) {
    return (await plans.getVisitByKey(visit.planId, visit.ordinal, visit.visitId))!;
  }

  it('P84-B01 reassigns a V2 visit only after Availability moves the allocation, with history and idempotent replay', async () => {
    const visit = await seedVisit();
    const result = await service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-b', vendorId: 'vendor-9' } }));
    expect(result).toMatchObject({ status: 'completed', kind: 'reassign', targetCrewId: 'crew-b', assignedCrewId: 'crew-b', source: { allocatedCrewId: 'crew-a', assignedCrewId: 'crew-a' } });
    const after = await reload(visit);
    expect(after).toMatchObject({ allocatedCrewId: 'crew-b', crewAssignment: { crewId: 'crew-b', assignedStaffIds: ['crew-b-s0', 'crew-b-s1'] }, serviceDate: '2027-01-06' });
    expect(after.pendingTransfer).toBeUndefined();
    expect(capacity.crewOf.get(`${visit.reservationId}#1`)).toEqual({ crewId: 'crew-b', date: '2027-01-06' });

    const history = await plans.listAssignmentHistory(visit.visitId);
    expect(history.find((row) => row.eventId === `TRANSFER#${result.operationId}`)).toMatchObject({ event: 'REASSIGNED', from: { crewId: 'crew-a' }, to: { crewId: 'crew-b' }, by: 'owner-1' });

    const replay = await service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-b' } }));
    expect(replay).toEqual(result);
    expect(capacity.calls).toBe(1);
    await expect(service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-c' } }))).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await transfersRepo.listDue('2099-01-01T00:00:00.000Z', 50)).not.toContain(result.operationId);
  });

  it('reports a transfer in the same transaction as the visit, and never one that was refused', async () => {
    process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED = 'true';
    try {
      const { ddbDocClient } = await import('@api-hub/utils');
      const { QueryCommand } = await import('@aws-sdk/lib-dynamodb');
      const outbox = async (visitId: string) => (await ddbDocClient.send(new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        ExpressionAttributeValues: { ':pk': `VISIT#${visitId}`, ':sk': 'OUTBOX#' },
      }))).Items ?? [];

      const moved = await seedVisit();
      await service.reschedule(request({ visitId: moved.visitId, body: { date: '2027-01-08' } }));
      expect(await outbox(moved.visitId)).toMatchObject([
        { change: 'rescheduled', payload: { previousServiceDate: '2027-01-06', serviceDate: '2027-01-08', crewId: 'crew-a' } },
      ]);

      const handedOver = await seedVisit();
      const result = await service.reassign(request({ visitId: handedOver.visitId, key: 'hand-over', body: { crewId: 'crew-b' } }));
      expect(await outbox(handedOver.visitId)).toMatchObject([
        { change: 'crewAssignmentChanged', payload: { cause: 'transfer', changeGroupId: result.operationId, previousCrewId: 'crew-a', crewId: 'crew-b' } },
      ]);

      const refused = await seedVisit();
      capacity.mode = 'reject';
      await expect(service.reassign(request({ visitId: refused.visitId, key: 'refused', body: { crewId: 'crew-b' } }))).rejects.toBeDefined();
      expect(await outbox(refused.visitId)).toEqual([]);
    } finally {
      delete process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED;
    }
  });

  it('P84-B02 a definitive Availability refusal unfences the visit unchanged', async () => {
    const visit = await seedVisit();
    capacity.mode = 'reject';
    await expect(service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-b' } }))).rejects.toMatchObject({ statusCode: 409, code: 'ALLOCATION_TRANSFER_NOT_FEASIBLE' });
    const after = await reload(visit);
    expect(after).toMatchObject({ allocatedCrewId: 'crew-a', crewAssignment: { crewId: 'crew-a' } });
    expect(after.pendingTransfer).toBeUndefined();
    expect(capacity.crewOf.get(`${visit.reservationId}#1`)?.crewId).toBe('crew-a');
    const replay = await service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-b' } }));
    expect(replay).toMatchObject({ status: 'failed', failureCode: 'ALLOCATION_TRANSFER_NOT_FEASIBLE' });
  });

  it('P84-B03 an unknown outcome keeps the visit fenced until recovery replays the same transferId', async () => {
    const visit = await seedVisit();
    capacity.mode = 'unknownAfter';
    const pending = await service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-b' } }));
    expect(pending.status).toBe('fenced');
    const fenced = await reload(visit);
    expect(fenced.pendingTransfer?.operationId).toBe(pending.operationId);
    expect(fenced.crewAssignment?.crewId).toBe('crew-a');

    // Nothing else may move the visit while it is fenced.
    await expect(service.reassign(request({ visitId: visit.visitId, key: 'key-2', body: { crewId: 'crew-c' } }))).rejects.toMatchObject({ code: 'TRANSFER_IN_PROGRESS' });
    const assignments = new crewAssignmentsModule.CrewAssignmentsService(plans, access, () => clock.now);
    await expect(assignments.remove(request({ visitId: visit.visitId }))).rejects.toMatchObject({ code: 'TRANSFER_IN_PROGRESS' });

    capacity.mode = 'ok';
    clock.now = new Date(clock.now.getTime() + 60_000);
    expect(await service.recoverDue()).toEqual({ processed: 1, failed: 0 });
    const after = await reload(visit);
    expect(after).toMatchObject({ allocatedCrewId: 'crew-b', crewAssignment: { crewId: 'crew-b' } });
    expect(after.pendingTransfer).toBeUndefined();
    expect(capacity.applied.size).toBe(1);
    const status = await service.getOperation(request({ visitId: visit.visitId, operationId: pending.operationId }));
    expect(status.status).toBe('completed');
  });

  it('P84-B04 retries exhausted leave the visit fenced for reconciliation and stop automatic retries', async () => {
    const visit = await seedVisit();
    capacity.mode = 'unknownBefore';
    const pending = await service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-b' } }));
    for (let index = 0; index < 4; index += 1) {
      clock.now = new Date(clock.now.getTime() + 10 * 60_000);
      await service.recoverDue();
    }
    const status = await service.getOperation(request({ visitId: visit.visitId, operationId: pending.operationId }));
    expect(status).toMatchObject({ status: 'reconciliationRequired', failureCode: 'CAPACITY_OUTCOME_UNKNOWN' });
    expect((await reload(visit)).pendingTransfer?.operationId).toBe(pending.operationId);
    expect(await transfersRepo.listDue('2099-01-01T00:00:00.000Z', 50)).not.toContain(pending.operationId);
    expect(capacity.applied.size).toBe(0);
  });

  it('P84-B05 a lost fence after Availability confirmed is never silently overwritten', async () => {
    const visit = await seedVisit();
    capacity.mode = 'unknownAfter';
    const pending = await service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-b' } }));
    const fenced = await reload(visit);
    const tampered = { ...fenced, version: fenced.version + 1 };
    delete tampered.pendingTransfer;
    await plans.saveVisit(tampered, fenced.version);
    capacity.mode = 'ok';
    clock.now = new Date(clock.now.getTime() + 60_000);
    await service.recoverDue();
    const status = await service.getOperation(request({ visitId: visit.visitId, operationId: pending.operationId }));
    expect(status).toMatchObject({ status: 'reconciliationRequired', failureCode: 'VISIT_FENCE_LOST' });
    expect((await reload(visit)).crewAssignment?.crewId).toBe('crew-a');
  });

  it('P84-B06 reschedules inside the policy window and keeps the crew assignment', async () => {
    const visit = await seedVisit();
    const result = await service.reschedule(request({ visitId: visit.visitId, body: { date: '2027-01-08' } }));
    expect(result).toMatchObject({ status: 'completed', targetDate: '2027-01-08', targetCrewId: 'crew-a' });
    const after = await reload(visit);
    expect(after).toMatchObject({ serviceDate: '2027-01-08', scheduleStartDate: '2027-01-08', scheduleEndDate: '2027-01-08', crewAssignment: { crewId: 'crew-a' } });
    expect(after.scheduleHistory.at(-1)).toMatchObject({ action: 'rescheduled', reason: `transfer:${result.operationId}`, to: { scheduleStartDate: '2027-01-08' } });
    expect((await plans.listVendorVisitsForDate('vendor-1', '2027-01-08')).map((row) => row.visitId)).toContain(visit.visitId);

    await expect(service.reschedule(request({ visitId: visit.visitId, key: 'past', body: { date: '2027-01-02' } }))).rejects.toMatchObject({ code: 'RESCHEDULE_DATE_NOT_ALLOWED' });
    await expect(service.reschedule(request({ visitId: visit.visitId, key: 'far', body: { date: '2027-01-30' } }))).rejects.toMatchObject({ code: 'RESCHEDULE_DATE_NOT_ALLOWED' });
    await expect(service.reschedule(request({ visitId: visit.visitId, key: 'same', body: { date: '2027-01-08' } }))).rejects.toMatchObject({ code: 'ALLOCATION_TRANSFER_NOT_REQUIRED' });
  });

  it('P84-B07 refuses unsafe requests before fencing or calling Availability', async () => {
    const visit = await seedVisit();
    const unpaid = await seedVisit({ entitlementStatus: 'renewalReserved' });
    const legacy = await seedVisit({ capacityEngine: 'legacy', reservationId: undefined, allocatedCrewId: undefined });
    const started = await seedVisit({ status: 'IN_PROGRESS', startedAt: '2027-01-04T00:00:00.000Z' });
    const other = await seedVisit({ vendorId: 'vendor-2' });

    await expect(service.reassign(request({ visitId: visit.visitId, user: 'staff-user', body: { crewId: 'crew-b' } }))).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.reassign(request({ visitId: visit.visitId, user: 'owner-2', body: { crewId: 'crew-b' } }))).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.reassign(request({ visitId: other.visitId, body: { crewId: 'crew-b' } }))).rejects.toMatchObject({ statusCode: 404, code: 'VISIT_NOT_FOUND' });
    await expect(service.reassign(request({ visitId: unpaid.visitId, body: { crewId: 'crew-b' } }))).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_ENTITLEMENT_UNPAID' });
    await expect(service.reassign(request({ visitId: legacy.visitId, body: { crewId: 'crew-b' } }))).rejects.toMatchObject({ code: 'ALLOCATION_TRANSFER_NOT_REQUIRED' });
    await expect(service.reassign(request({ visitId: started.visitId, body: { crewId: 'crew-b' } }))).rejects.toMatchObject({ code: 'VISIT_NOT_SCHEDULED' });
    await expect(service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-foreign' } }))).rejects.toMatchObject({ statusCode: 404, code: 'CREW_NOT_FOUND' });
    await expect(service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-off' } }))).rejects.toMatchObject({ code: 'CREW_INACTIVE' });
    await expect(service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-small' } }))).rejects.toMatchObject({ code: 'CREW_TOO_SMALL' });
    await expect(service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-a' } }))).rejects.toMatchObject({ code: 'ALLOCATION_TRANSFER_NOT_REQUIRED' });
    await expect(service.reassign(request({ visitId: visit.visitId, key: '', body: { crewId: 'crew-b' } }))).rejects.toMatchObject({ statusCode: 400 });
    expect(capacity.calls).toBe(0);
    expect((await reload(visit)).version).toBe(visit.version);
  });

  it('P84-B08 concurrent reassignments of one visit move capacity once', async () => {
    const visit = await seedVisit();
    const results = await Promise.allSettled([
      service.reassign(request({ visitId: visit.visitId, key: 'k1', body: { crewId: 'crew-b' } })),
      service.reassign(request({ visitId: visit.visitId, key: 'k2', body: { crewId: 'crew-c' } })),
    ]);
    const completed = results.filter((result) => result.status === 'fulfilled' && result.value.status === 'completed');
    const refused = results.filter((result) => result.status === 'rejected');
    expect(completed).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409 });
    expect(capacity.applied.size).toBe(1);
    const winner = (completed[0] as PromiseFulfilledResult<ServiceModule.VisitTransferView>).value.targetCrewId;
    expect((await reload(visit)).crewAssignment?.crewId).toBe(winner);
    expect(capacity.crewOf.get(`${visit.reservationId}#1`)?.crewId).toBe(winner);
  });

  it('P84-B09 lists vendor-scoped assignment history with pagination', async () => {
    const visit = await seedVisit();
    await service.reassign(request({ visitId: visit.visitId, key: 'h1', body: { crewId: 'crew-b' } }));
    await service.reassign(request({ visitId: visit.visitId, key: 'h2', body: { crewId: 'crew-c' } }));
    const first = await service.history(request({ visitId: visit.visitId, query: { limit: '2' } }));
    expect(first.items).toHaveLength(2);
    expect(first.nextToken).toBeTruthy();
    const second = await service.history(request({ visitId: visit.visitId, query: { limit: '2', nextToken: first.nextToken! } }));
    const events = [...first.items, ...second.items].map((row) => row.event);
    expect(events[0]).toBe('INITIALIZED');
    expect(events.filter((event) => event === 'REASSIGNED')).toHaveLength(2);
    expect(second.nextToken).toBeNull();
    await expect(service.history(request({ visitId: visit.visitId, user: 'owner-2', vendorId: 'vendor-2' }))).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.history(request({ visitId: visit.visitId, query: { limit: '0' } }))).rejects.toMatchObject({ statusCode: 400 });
  });

  it('P84-B10 eligible crews combine roster rules with Availability capacity', async () => {
    const visit = await seedVisit();
    capacity.freeCrews = new Set(['crew-b']);
    const result = await service.eligibleCrews(request({ visitId: visit.visitId }));
    expect(result.capacityChecked).toBe(true);
    const byId = Object.fromEntries(result.crews.map((item) => [item.crewId, item]));
    expect(byId['crew-a']).toMatchObject({ eligible: false, reasonCode: 'currentCrew' });
    expect(byId['crew-b']).toMatchObject({ eligible: true, freeMinutes: 120 });
    expect(byId['crew-c']).toMatchObject({ eligible: false, reasonCode: 'noCapacity' });
    expect(byId['crew-off']).toMatchObject({ eligible: false, reasonCode: 'crewInactive' });
    expect(byId['crew-small']).toMatchObject({ eligible: false, reasonCode: 'crewTooSmall' });
  });

  it('shared team queue: of members acting at the same moment exactly one takes and one starts a visit', async () => {
    const { PackageVisitsService } = await import('./package-visits.service');
    const visits = new PackageVisitsService(plans, {} as never, {} as never);
    // Plan totals are not part of this check.
    jest.spyOn(visits as unknown as { refreshPlanProgress: () => Promise<void> }, 'refreshPlanProgress').mockResolvedValue();
    const visit = await seedVisit({ serviceDate: '2027-01-04', scheduleStartDate: '2027-01-04', scheduleEndDate: '2027-01-04', crewAssignment: { crewId: 'crew-a', assignedAt: '2027-01-03T00:00:00.000Z', assignedBy: 'capacityAllocation' } });
    const members = ['s0', 's1', 's2', 's3', 's4'];
    const team = new Set(members);

    const claims = await Promise.allSettled(members.map((staffId) => visits.applyClaim(visit, staffId, clock.now, team)));
    expect(claims.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const claimed = (await plans.getVisitById(visit.visitId))!;
    const holder = claimed.claims![0].staffId;
    expect(claimed).toMatchObject({ version: 2, claims: [{ staffId: holder }] });

    const plan = { planId: visit.planId, vendorId: visit.vendorId, customerId: visit.customerId, status: 'ACTIVE', version: 1 } as never;
    const lateStarts = await Promise.allSettled(members.filter((id) => id !== holder)
      .map((staffId) => visits.applyStart(plan, claimed, staffId, clock.now.toISOString(), { activeStaffIds: team })));
    expect(lateStarts.map((result) => (result.status === 'rejected' ? result.reason.code : 'started')))
      .toEqual(members.slice(1).map(() => 'VISIT_ALREADY_CLAIMED'));

    const starts = await Promise.allSettled(members
      .map((staffId) => visits.applyStart(plan, claimed, staffId, clock.now.toISOString(), { activeStaffIds: team })));
    expect(starts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const started = (await plans.getVisitById(visit.visitId))!;
    expect(started).toMatchObject({ status: 'IN_PROGRESS', startedBy: holder, claims: [{ staffId: holder }] });

    const history = await plans.listAssignmentHistory(visit.visitId);
    expect(history.map((row) => row.event).sort()).toEqual(['CLAIMED', 'INITIALIZED']);
    expect(history.find((row) => row.event === 'INITIALIZED')?.to).toMatchObject({ status: 'ASSIGNED', crewId: 'crew-a', assignedBy: 'capacityAllocation' });
  });

  it('gives a moved visit back to the target team queue', async () => {
    const visit = await seedVisit({ claims: [{ staffId: 'crew-a-s0', claimedAt: '2027-01-04T00:00:00.000Z', expiresAt: '2027-01-04T02:00:00.000Z' }] });
    await service.reassign(request({ visitId: visit.visitId, body: { crewId: 'crew-b' } }));
    const moved = (await plans.getVisitById(visit.visitId))!;
    expect(moved.crewAssignment?.crewId).toBe('crew-b');
    expect(moved.claims).toBeUndefined();
  });

  it('backfill: assigns old allocated visits once and leaves a manager\'s removal alone', async () => {
    const { assignAllocatedVisits } = await import('../scripts/assign-allocated-visits');
    // eslint-disable-next-line mvrx/no-direct-dynamodb
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    // eslint-disable-next-line mvrx/no-direct-dynamodb
    const { DynamoDBDocumentClient } = await import('@aws-sdk/lib-dynamodb');
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ endpoint, region: 'ap-south-1', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } }));
    const unassigned = { assignmentStatus: 'UNASSIGNED' as const, crewAssignment: undefined };
    const old = await seedVisit(unassigned);
    const removed = await seedVisit(unassigned);
    await plans.saveVisitAssignmentWithHistory({
      next: { ...removed, version: 2 },
      expectedVersion: 1,
      history: { visitId: removed.visitId, planId: removed.planId, vendorId: removed.vendorId, eventId: 'UNASSIGNED#1', event: 'UNASSIGNED', at: clock.now.toISOString(), by: 'owner-1', to: { status: 'UNASSIGNED', crewId: null, assignedStaffIds: [] } },
    });

    expect(await assignAllocatedVisits({ doc, table: TABLE, apply: false })).toMatchObject({ dryRun: true, visitsToAssign: 1, leftUnassigned: [removed.visitId], applied: [] });
    expect((await plans.getVisitById(old.visitId))!.crewAssignment).toBeUndefined();
    expect(await assignAllocatedVisits({ doc, table: TABLE, apply: true })).toMatchObject({ applied: [old.visitId], failed: [] });
    expect(await plans.getVisitById(old.visitId)).toMatchObject({ assignmentStatus: 'ASSIGNED', crewAssignment: { crewId: 'crew-a', assignedBy: 'capacityAllocation' }, version: 2 });
    expect(await assignAllocatedVisits({ doc, table: TABLE, apply: true })).toMatchObject({ visitsToAssign: 0, applied: [] });
    doc.destroy();
  });
});
