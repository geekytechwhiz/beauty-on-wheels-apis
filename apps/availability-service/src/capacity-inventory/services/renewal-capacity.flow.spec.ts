import '../testing/capacity-test-env.test-helper';

import type { CapacityInventoryConfig } from '../config';
import { SNAPSHOT_SOURCE } from '../domain/constants';
import { CapacityReservationError } from '../domain/reservation-errors';
import type { AllocationManifest } from '../domain/reservation-records';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import type { TransactAction } from '../repositories/capacity-inventory.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationPlanningService } from './allocation-planning.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CapacityReservationService } from './capacity-reservation.service';
import { CommitmentIntakeService, INTAKE_OUTCOME } from './commitment-intake.service';
import { RenewalCapacityService, renewalChunks } from './renewal-capacity.service';
import { ReservationAuditService } from './reservation-audit.service';

jest.setTimeout(120_000);

const store = createCapacityTestStore();
const POOL = 'pool-1';

/** Fails the n-th renewal chunk to simulate a crashed invocation. */
class CrashingRepository extends CapacityReservationRepository {
  crashAfter = Number.POSITIVE_INFINITY;
  renewalChunks = 0;

  override async transact(actions: TransactAction[]): Promise<void> {
    const update = actions[0]?.Update as { UpdateExpression?: string } | undefined;
    if (update?.UpdateExpression?.includes('renewalAppliedChunks')) {
      if (this.renewalChunks >= this.crashAfter) throw new Error('simulated crash');
      this.renewalChunks += 1;
    }
    return super.transact(actions);
  }
}

let clock: FakeClock;
let config: CapacityInventoryConfig;
let repository: CapacityReservationRepository;
let planning: AllocationPlanningService;
let reservations: CapacityReservationService;
let renewals: RenewalCapacityService;
let audit: ReservationAuditService;

function wire(overrides: Partial<CapacityInventoryConfig> = {}, repo: CapacityReservationRepository = new CapacityReservationRepository()) {
  config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7, reservationMode: 'nonProduction', ...overrides });
  repository = repo;
  planning = new AllocationPlanningService(repository, new FakeCatalog(), config, clock, sequentialIds('manifest'));
  reservations = new CapacityReservationService(repository, config, clock, undefined, sequentialIds('rsv'));
  renewals = new RenewalCapacityService(repository, config, clock);
  audit = new ReservationAuditService(repository, config, clock);
}

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  wire();
  const generation = new CapacityGenerationService(repository, config, clock);
  const intake = new CommitmentIntakeService(repository, generation, config, clock);
  const supply = buildSupply();
  const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-1', correlationId: 'corr' });
  expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
  expect((await generation.run(POOL, result.revision as number, 600_000)).outcome).toBe('ready');
});

afterAll(async () => {
  await store.teardown();
});

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CapacityReservationError) return error.reservationCode;
    throw error;
  }
  throw new Error('expected a capacity rejection');
}

async function confirmedTwoCyclePlan() {
  const manifest: AllocationManifest = await planning.prepare({
    planId: 'plan-1',
    customerId: 'customer-1',
    communityId: 'community-1',
    offeringId: 'offering-1',
    vehicleType: 'sedan',
    visitWindowId: 'morning',
    planningStartDate: '2027-01-04',
    autoRenew: true,
    idempotencyKey: 'prepare-1',
  });
  expect(manifest.billingCycleCount).toBe(2);
  const held = await reservations.hold({
    manifestId: manifest.manifestId,
    manifestChecksum: manifest.checksum,
    planId: 'plan-1',
    customerId: 'customer-1',
    paymentAttemptId: 'attempt-1',
    paymentAssociation: 'checkout',
    idempotencyKey: 'hold-1',
  });
  return reservations.confirm({
    reservationId: held.reservationId,
    paymentAttemptId: 'attempt-1',
    confirmationReference: 'order-1',
    paidBillingCycles: [1],
    idempotencyKey: 'confirm-1',
  });
}

async function totals() {
  let held = 0;
  let sold = 0;
  let renewal = 0;
  for (const month of ['2027-01', '2027-02', '2027-03']) {
    for (const bucket of await repository.listBuckets(POOL, month, '2027-01-04', '2027-03-10')) {
      held += bucket.heldMinutes;
      sold += bucket.soldMinutes;
      renewal += bucket.renewalReservedMinutes ?? 0;
    }
  }
  return { held, sold, renewal };
}

async function expectNoDrift(reservationId: string) {
  const first = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-01-04', toDate: '2027-02-28' });
  const second = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-03-01', toDate: '2027-03-10' });
  expect([...first.drift, ...second.drift]).toEqual([]);
  expect(await audit.auditReservation(reservationId)).toEqual([]);
}

describe(`renewal capacity (${store.mode})`, () => {
  it('P4-T50 a paid renewal turns the next cycle into confirmed capacity without changing sold minutes', async () => {
    const confirmed = await confirmedTwoCyclePlan();
    expect(await totals()).toEqual({ held: 0, sold: 360, renewal: 180 });
    const input = { reservationId: confirmed.reservationId, billingCycle: 2, confirmationReference: 'renewal-order-2', idempotencyKey: 'renew-2' };

    const renewed = await renewals.confirmCycle(input);
    expect(renewed).toMatchObject({
      status: 'confirmed',
      paidBillingCycles: [1, 2],
      confirmedMinutes: 360,
      renewalReservedMinutes: 0,
      confirmedAllocations: 8,
      renewalReservedAllocations: 0,
    });
    expect(renewed).not.toHaveProperty('renewalOperation');
    expect(await totals()).toEqual({ held: 0, sold: 360, renewal: 0 });
    expect((await reservations.listAllocations(confirmed.reservationId)).every((allocation) => allocation.status === 'confirmed')).toBe(true);
    await expectNoDrift(confirmed.reservationId);

    expect(await renewals.confirmCycle(input)).toMatchObject({ version: renewed.version });
    expect(await rejectionCode(renewals.confirmCycle({ ...input, idempotencyKey: 'other' }))).toBe('IDEMPOTENCY_CONFLICT');
    expect(await rejectionCode(renewals.confirmCycle({ ...input, billingCycle: 3, idempotencyKey: 'renew-3' }))).toBe('RENEWAL_CYCLE_NOT_RESERVED');
    expect(
      await rejectionCode(renewals.releaseCycles({ reservationId: confirmed.reservationId, fromBillingCycle: 2, reason: 'renewalNotPaid', idempotencyKey: 'rel' })),
    ).toBe('RENEWAL_CYCLE_NOT_RESERVED');
  });

  it('P4-T51 an unpaid renewal gives its reserved capacity back and can no longer be confirmed', async () => {
    const confirmed = await confirmedTwoCyclePlan();
    const input = { reservationId: confirmed.reservationId, fromBillingCycle: 2, reason: 'renewalNotPaid', idempotencyKey: 'lapse-2' };
    const released = await renewals.releaseCycles(input);
    expect(released).toMatchObject({
      status: 'confirmed',
      paidBillingCycles: [1],
      confirmedMinutes: 180,
      renewalReservedMinutes: 0,
      releasedMinutes: 180,
      renewalReleasedFromCycle: 2,
      renewalReleaseReason: 'renewalNotPaid',
    });
    expect(await totals()).toEqual({ held: 0, sold: 180, renewal: 0 });
    const cycleTwo = (await reservations.listAllocations(confirmed.reservationId)).filter((allocation) => allocation.billingCycle === 2);
    expect(cycleTwo.map((allocation) => allocation.status)).toEqual(['released', 'released', 'released', 'released']);
    const bucket = await repository.getBucket(cycleTwo[0]);
    expect(bucket).toMatchObject({ soldMinutes: 0, renewalReservedMinutes: 0, availableMinutes: bucket!.sellableMinutes });
    await expectNoDrift(confirmed.reservationId);

    expect(await renewals.releaseCycles(input)).toMatchObject({ version: released.version });
    expect(
      await rejectionCode(renewals.confirmCycle({ reservationId: confirmed.reservationId, billingCycle: 2, confirmationReference: 'late', idempotencyKey: 'late' })),
    ).toBe('RENEWAL_CYCLE_RELEASED');
  });

  it('P4-T52 an interrupted renewal resumes on replay and blocks a competing renewal operation meanwhile', async () => {
    const crashing = new CrashingRepository();
    wire({ reservationChunkMaxWrites: 4 }, crashing);
    const confirmed = await confirmedTwoCyclePlan();
    crashing.crashAfter = 1;
    const input = { reservationId: confirmed.reservationId, billingCycle: 2, confirmationReference: 'renewal-order-2', idempotencyKey: 'renew-2' };
    await expect(renewals.confirmCycle(input)).rejects.toThrow('simulated crash');
    const partial = await repository.getReservation(confirmed.reservationId);
    expect(partial).toMatchObject({ renewalAppliedChunks: 1, paidBillingCycles: [1] });
    await expectNoDrift(confirmed.reservationId);

    clock.advance(120_000);
    expect(
      await rejectionCode(renewals.releaseCycles({ reservationId: confirmed.reservationId, fromBillingCycle: 2, reason: 'renewalNotPaid', idempotencyKey: 'lapse' })),
    ).toBe('RESERVATION_IN_PROGRESS');

    crashing.crashAfter = Number.POSITIVE_INFINITY;
    expect(await renewals.confirmCycle(input)).toMatchObject({ paidBillingCycles: [1, 2], renewalReservedMinutes: 0, confirmedMinutes: 360 });
    expect(await totals()).toEqual({ held: 0, sold: 360, renewal: 0 });
    await expectNoDrift(confirmed.reservationId);
  });

  it('refuses renewal writes while reservations are disabled and validates input', async () => {
    const confirmed = await confirmedTwoCyclePlan();
    expect(await rejectionCode(renewals.confirmCycle({ reservationId: confirmed.reservationId, billingCycle: 1, confirmationReference: 'x', idempotencyKey: 'k' }))).toBe(
      'VALIDATION_ERROR',
    );
    expect(await rejectionCode(renewals.releaseCycles({ reservationId: confirmed.reservationId, fromBillingCycle: 2, reason: 'whatever', idempotencyKey: 'k' }))).toBe(
      'VALIDATION_ERROR',
    );
    wire({ reservationMode: 'disabled' });
    expect(await rejectionCode(renewals.confirmCycle({}))).toBe('RESERVATIONS_DISABLED');
    expect(await rejectionCode(renewals.releaseCycles({}))).toBe('RESERVATIONS_DISABLED');
  });
});

describe('renewalChunks', () => {
  const allocation = (ordinal: number, crewId: string) =>
    ({ ordinal, part: 0, capacityPoolId: POOL, date: '2027-02-01', crewId, blockId: 'b', crewMinutes: 10 }) as never;

  it('never exceeds the write limit and never repeats a bucket inside one transaction', () => {
    const items = [...Array.from({ length: 10 }, (_, index) => allocation(index, 'crew-a')), allocation(99, 'crew-b')];
    const chunks = renewalChunks(items, 5);
    for (const chunk of chunks) {
      const buckets = new Set(chunk.map((item: { crewId: string }) => item.crewId));
      expect(1 + buckets.size + chunk.length).toBeLessThanOrEqual(5);
    }
    expect(chunks.flat()).toHaveLength(11);
  });
});
