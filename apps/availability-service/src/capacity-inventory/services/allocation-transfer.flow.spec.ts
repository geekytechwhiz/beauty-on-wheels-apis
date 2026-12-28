import '../testing/capacity-test-env.test-helper';

import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import { SNAPSHOT_SOURCE } from '../domain/constants';
import { PAYMENT_DISPOSITION } from '../domain/reservation-constants';
import { CapacityReservationError } from '../domain/reservation-errors';
import type { AllocationManifest } from '../domain/reservation-records';
import { CapacityReservationRepository, type BucketRef } from '../repositories/capacity-reservation.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationPlanningService } from './allocation-planning.service';
import { AllocationTransferService } from './allocation-transfer.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CAPACITY_METRIC, setCapacityMetricSink, type CapacityMetricName } from './capacity-metrics';
import { CapacityReservationService } from './capacity-reservation.service';
import { CommitmentIntakeService, INTAKE_OUTCOME } from './commitment-intake.service';
import { ReservationAuditService } from './reservation-audit.service';

jest.setTimeout(120_000);

const store = createCapacityTestStore();
const POOL = 'pool-1';
const FROM = '2027-01-04';
const TO = '2027-03-10';

let clock: FakeClock;
let repository: CapacityReservationRepository;
let generation: CapacityGenerationService;
let planning: AllocationPlanningService;
let reservations: CapacityReservationService;
let audit: ReservationAuditService;
let transfers: AllocationTransferService;
let metrics: CapacityMetricName[];

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  metrics = [];
  setCapacityMetricSink({ record: (name) => metrics.push(name) });
  const config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7, reservationMode: 'nonProduction' });
  repository = new CapacityReservationRepository();
  generation = new CapacityGenerationService(repository, config, clock);
  const intake = new CommitmentIntakeService(repository, generation, config, clock);
  planning = new AllocationPlanningService(repository, new FakeCatalog(), config, clock, sequentialIds('manifest'));
  reservations = new CapacityReservationService(
    repository,
    config,
    clock,
    { getDisposition: async () => PAYMENT_DISPOSITION.UNKNOWN },
    sequentialIds('rsv'),
  );
  audit = new ReservationAuditService(repository, config, clock);
  transfers = new AllocationTransferService(repository, clock, generation);
  const supply: VendorCommitmentSupply = buildSupply({ crewIds: ['crew-a', 'crew-b'] });
  const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-1', correlationId: 'corr' });
  expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
  expect((await generation.run(POOL, result.revision as number, 600_000)).outcome).toBe('ready');
});

afterAll(async () => {
  setCapacityMetricSink(undefined);
  await store.teardown();
});

async function confirmedPlan(planId = 'plan-1') {
  const manifest: AllocationManifest = await planning.prepare({
    planId,
    customerId: 'customer-1',
    communityId: 'community-1',
    offeringId: 'offering-1',
    vehicleType: 'sedan',
    visitWindowId: 'morning',
    planningStartDate: '2027-01-04',
    autoRenew: false,
    idempotencyKey: `prepare-${planId}`,
  });
  const held = await reservations.hold({
    manifestId: manifest.manifestId,
    manifestChecksum: manifest.checksum,
    planId,
    customerId: 'customer-1',
    paymentAttemptId: `pay-${planId}`,
    paymentAssociation: 'none',
    idempotencyKey: `hold-${planId}`,
  });
  await reservations.confirm({
    reservationId: held.reservationId,
    paymentAttemptId: held.paymentAttemptId,
    confirmationReference: `order-${planId}`,
    paidBillingCycles: [1],
    idempotencyKey: `confirm-${planId}`,
  });
  const allocations = await reservations.listAllocations(held.reservationId);
  return { held, manifest, allocations };
}

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CapacityReservationError) return error.reservationCode;
    throw error;
  }
  throw new Error('expected a capacity rejection');
}

async function bucket(ref: Omit<BucketRef, 'capacityPoolId'>) {
  return repository.getBucket({ capacityPoolId: POOL, ...ref });
}

async function totals() {
  let held = 0;
  let sold = 0;
  for (const month of ['2027-01', '2027-02', '2027-03']) {
    for (const item of await repository.listBuckets(POOL, month, FROM, TO)) {
      held += item.heldMinutes;
      sold += item.soldMinutes;
      expect(item.soldMinutes).toBeGreaterThanOrEqual(0);
      expect(item.availableMinutes).toBeGreaterThanOrEqual(0);
    }
  }
  return { held, sold };
}

async function expectNoDrift() {
  const first = await audit.auditPool({ capacityPoolId: POOL, fromDate: FROM, toDate: '2027-02-28' });
  const second = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-03-01', toDate: TO });
  expect([...first.drift, ...second.drift]).toEqual([]);
}

describe(`allocation transfer (${store.mode})`, () => {
  it('P84-T01 reassigns one confirmed allocation to another crew atomically and replays idempotently', async () => {
    const { held, allocations } = await confirmedPlan();
    const source = allocations.find((allocation) => allocation.date === '2027-01-06')!;
    const otherCrew = source.crewId === 'crew-a' ? 'crew-b' : 'crew-a';
    const before = await totals();

    const targets = await transfers.listTargets({ reservationId: held.reservationId, ordinal: source.ordinal });
    expect(targets.targets.map((target) => target.crewId)).toContain(otherCrew);
    expect(targets.source).toEqual({ crewId: source.crewId, blockId: source.blockId, date: '2027-01-06' });

    const input = { reservationId: held.reservationId, ordinal: source.ordinal, transferId: 'op-1', targetCrewId: otherCrew, reason: 'manager reassign' };
    const result = await transfers.transfer(input);
    expect(result).toMatchObject({ idempotent: false, crewMinutes: 45, fromBucket: { crewId: source.crewId }, toBucket: { crewId: otherCrew, date: '2027-01-06' } });
    expect(await bucket({ date: '2027-01-06', crewId: source.crewId, blockId: source.blockId })).toMatchObject({ soldMinutes: 0 });
    expect(await bucket({ date: '2027-01-06', crewId: otherCrew, blockId: result.toBucket.blockId })).toMatchObject({ soldMinutes: 45 });
    expect(await totals()).toEqual(before);
    await expectNoDrift();
    expect(await audit.auditReservation(held.reservationId)).toEqual([]);

    const moved = (await reservations.listAllocations(held.reservationId)).find((allocation) => allocation.ordinal === source.ordinal)!;
    expect(moved).toMatchObject({ crewId: otherCrew, status: 'confirmed', version: source.version + 1 });

    const replay = await transfers.transfer(input);
    expect(replay).toMatchObject({ idempotent: true, toBucket: result.toBucket });
    expect(await totals()).toEqual(before);
    expect(await rejectionCode(transfers.transfer({ ...input, targetCrewId: source.crewId }))).toBe('IDEMPOTENCY_CONFLICT');
    expect(metrics).toContain(CAPACITY_METRIC.TRANSFER_COMPLETED);
  });

  it('P84-T02 reschedules within the paid billing cycle and moves the owner index to the new date', async () => {
    const { held, allocations } = await confirmedPlan();
    const source = allocations.find((allocation) => allocation.date === '2027-01-06')!;
    const before = await totals();
    const result = await transfers.transfer({
      reservationId: held.reservationId,
      ordinal: source.ordinal,
      transferId: 'op-date',
      targetCrewId: source.crewId,
      targetDate: '2027-01-07',
      reason: 'customer asked',
    });
    expect(result.toBucket).toMatchObject({ date: '2027-01-07', crewId: source.crewId });
    expect(await bucket({ date: '2027-01-06', crewId: source.crewId, blockId: source.blockId })).toMatchObject({ soldMinutes: 0 });
    const moved = (await reservations.listAllocations(held.reservationId)).find((allocation) => allocation.ordinal === source.ordinal)!;
    expect(moved).toMatchObject({ date: '2027-01-07', serviceDate: '2027-01-07' });
    expect(await totals()).toEqual(before);
    await expectNoDrift();
  });

  it('P84-T03 refuses a target without capacity and leaves every balance untouched', async () => {
    const { held, allocations } = await confirmedPlan();
    const source = allocations.find((allocation) => allocation.date === '2027-01-06')!;
    const otherCrew = source.crewId === 'crew-a' ? 'crew-b' : 'crew-a';
    for (const target of (await transfers.listTargets({ reservationId: held.reservationId, ordinal: source.ordinal })).targets) {
      if (target.crewId !== otherCrew) continue;
      const full = (await bucket({ date: target.date, crewId: target.crewId, blockId: target.blockId }))!;
      await repository.transact([
        repository.bucketReplaceAction({ ...full, soldMinutes: full.sellableMinutes, availableMinutes: 0, version: full.version + 1 }, full.version),
      ]);
    }
    const snapshot = await store.dump();
    expect(await rejectionCode(transfers.transfer({ reservationId: held.reservationId, ordinal: source.ordinal, transferId: 'op-full', targetCrewId: otherCrew, reason: 'r' }))).toBe('ALLOCATION_TRANSFER_NOT_FEASIBLE');
    expect(await rejectionCode(transfers.transfer({ reservationId: held.reservationId, ordinal: source.ordinal, transferId: 'op-ghost', targetCrewId: 'crew-z', reason: 'r' }))).toBe('ALLOCATION_TRANSFER_NOT_FEASIBLE');
    expect(await store.dump()).toEqual(snapshot);
    expect(metrics).toContain(CAPACITY_METRIC.TRANSFER_REJECTED);
  });

  it('P84-T04 only moves confirmed allocations, inside the paid cycle, never into the past or onto the same bucket', async () => {
    const manifest = await planning.prepare({
      planId: 'plan-held', customerId: 'customer-1', communityId: 'community-1', offeringId: 'offering-1', vehicleType: 'sedan',
      visitWindowId: 'morning', planningStartDate: '2027-01-04', autoRenew: false, idempotencyKey: 'prepare-held',
    });
    const held = await reservations.hold({
      manifestId: manifest.manifestId, manifestChecksum: manifest.checksum, planId: 'plan-held', customerId: 'customer-1',
      paymentAttemptId: 'pay-held', paymentAssociation: 'none', idempotencyKey: 'hold-held',
    });
    expect(await rejectionCode(transfers.transfer({ reservationId: held.reservationId, ordinal: 1, transferId: 'op-h', targetCrewId: 'crew-b', reason: 'r' }))).toBe('ALLOCATION_TRANSFER_NOT_ALLOWED');

    const confirmed = await confirmedPlan('plan-2');
    const source = confirmed.allocations[0];
    const base = { reservationId: confirmed.held.reservationId, ordinal: source.ordinal, targetCrewId: source.crewId, reason: 'r' };
    expect(await rejectionCode(transfers.transfer({ ...base, transferId: 'op-past', targetDate: '2027-01-01' }))).toBe('ALLOCATION_TRANSFER_NOT_ALLOWED');
    expect(await rejectionCode(transfers.transfer({ ...base, transferId: 'op-far', targetDate: '2027-03-08' }))).toBe('ALLOCATION_TRANSFER_NOT_ALLOWED');
    expect(await rejectionCode(transfers.transfer({ ...base, transferId: 'op-same' }))).toBe('ALLOCATION_TRANSFER_NOT_ALLOWED');
    expect(await rejectionCode(transfers.transfer({ ...base, transferId: 'op-bad', targetDate: '07-01-2027' }))).toBe('VALIDATION_ERROR');
    expect(await rejectionCode(transfers.transfer({ ...base, ordinal: 999, transferId: 'op-missing' }))).toBe('VALIDATION_ERROR');
  });

  it('P84-T05 concurrent retries of one transfer write exactly one move', async () => {
    const { held, allocations } = await confirmedPlan();
    const source = allocations.find((allocation) => allocation.date === '2027-01-06')!;
    const otherCrew = source.crewId === 'crew-a' ? 'crew-b' : 'crew-a';
    const before = await totals();
    const input = { reservationId: held.reservationId, ordinal: source.ordinal, transferId: 'op-race', targetCrewId: otherCrew, reason: 'r' };
    const results = await Promise.allSettled([transfers.transfer(input), transfers.transfer(input), transfers.transfer(input)]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    expect(await totals()).toEqual(before);
    await expectNoDrift();
    const ledgers = (await store.dump()).filter((item) => String(item.SK).startsWith('MIGRATION#'));
    expect(ledgers).toHaveLength(1);
    const moved = (await reservations.listAllocations(held.reservationId)).find((allocation) => allocation.ordinal === source.ordinal)!;
    expect(moved.crewId).toBe(otherCrew);
  });
});
