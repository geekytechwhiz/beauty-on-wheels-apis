import '../testing/capacity-test-env.test-helper';

import type { CapacityInventoryConfig } from '../config';
import { SNAPSHOT_SOURCE } from '../domain/constants';
import { CapacityReservationError } from '../domain/reservation-errors';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationPlanningService } from './allocation-planning.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CapacityReservationService } from './capacity-reservation.service';
import { CommitmentIntakeService } from './commitment-intake.service';
import { RenewalCapacityService } from './renewal-capacity.service';
import { RenewalExtensionService } from './renewal-extension.service';
import { ReservationAuditService } from './reservation-audit.service';

jest.setTimeout(120_000);

const store = createCapacityTestStore();
const POOL = 'pool-1';

let clock: FakeClock;
let config: CapacityInventoryConfig;
let repository: CapacityReservationRepository;
let generation: CapacityGenerationService;
let extension: RenewalExtensionService;
let renewals: RenewalCapacityService;
let reservations: CapacityReservationService;
let audit: ReservationAuditService;

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7, reservationMode: 'nonProduction' });
  repository = new CapacityReservationRepository();
  generation = new CapacityGenerationService(repository, config, clock);
  extension = new RenewalExtensionService(repository, config, clock, sequentialIds('ext'));
  renewals = new RenewalCapacityService(repository, config, clock);
  reservations = new CapacityReservationService(repository, config, clock, undefined, sequentialIds('rsv'));
  audit = new ReservationAuditService(repository, config, clock);
  const intake = new CommitmentIntakeService(repository, generation, config, clock);
  const result = await intake.ingest({ supply: buildSupply(), source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-1', correlationId: 'corr' });
  await generation.run(POOL, result.revision as number, 600_000);
});

afterAll(() => store.teardown());

async function confirmedPlan(planId = 'plan-1', autoRenew = true): Promise<string> {
  const planning = new AllocationPlanningService(repository, new FakeCatalog(), config, clock, sequentialIds(`manifest-${planId}`));
  const manifest = await planning.prepare({
    planId, customerId: 'customer-1', communityId: 'community-1', offeringId: 'offering-1', vehicleType: 'sedan',
    visitWindowId: 'morning', planningStartDate: '2027-01-04', autoRenew, idempotencyKey: `prepare-${planId}`,
  });
  const held = await reservations.hold({
    manifestId: manifest.manifestId, manifestChecksum: manifest.checksum, planId, customerId: 'customer-1',
    paymentAttemptId: `attempt-${planId}`, paymentAssociation: 'checkout', idempotencyKey: `hold-${planId}`,
  });
  await reservations.confirm({
    reservationId: held.reservationId, paymentAttemptId: `attempt-${planId}`, confirmationReference: 'order-1',
    paidBillingCycles: [1], idempotencyKey: `confirm-${planId}`,
  });
  return held.reservationId;
}

/** A month passes and the rolling inventory is topped up. */
async function nextMonth(): Promise<void> {
  clock.set('2027-02-04T00:30:00.000Z');
  const job = await generation.requestGeneration(POOL, 'horizonExtension');
  expect((await generation.run(POOL, job!.revision, 600_000)).outcome).toBe('ready');
}

async function code(promise: Promise<unknown>): Promise<string> {
  return promise.then(() => 'resolved', (error) => {
    if (error instanceof CapacityReservationError) return error.reservationCode;
    throw error;
  });
}

async function expectNoDrift(reservationId: string) {
  for (const [fromDate, toDate] of [['2027-01-04', '2027-02-28'], ['2027-03-01', '2027-04-10']]) {
    expect((await audit.auditPool({ capacityPoolId: POOL, fromDate, toDate })).drift).toEqual([]);
  }
  expect(await audit.auditReservation(reservationId)).toEqual([]);
}

describe(`renewal extension (${store.mode})`, () => {
  it('EG-N09 adds the next cycle once the horizon reaches it, on the original start date, and never twice', async () => {
    const reservationId = await confirmedPlan();
    expect(await extension.extend({ reservationId })).toMatchObject({ billingCycleCount: 2, extensions: [], nextEligibleDate: '2027-02-04' });

    await nextMonth();
    const added = await extension.extend({ reservationId });
    expect(added).toMatchObject({
      billingCycleCount: 3,
      extensions: [{ billingCycle: 3, startDate: '2027-03-04', endDateExclusive: '2027-04-04' }],
      nextEligibleDate: '2027-03-04',
    });
    expect(added.blocked).toBeUndefined();
    const allocations = await reservations.listAllocations(reservationId);
    expect(allocations.map((item) => item.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(new Set(allocations.map((item) => item.occurrenceId)).size).toBe(12);
    expect(allocations.slice(8).every((item) => item.status === 'renewalReserved' && item.billingCycle === 3)).toBe(true);
    const lines = await repository.listManifestLines(added.extensions[0].manifestId);
    expect(lines.map((line) => line.ordinal)).toEqual([9, 10, 11, 12]);

    expect(await extension.extend({ reservationId })).toEqual(added);
    expect(await reservations.listAllocations(reservationId)).toHaveLength(12);
    await expectNoDrift(reservationId);
  });

  it('EG-N09 concurrent extensions reserve the cycle once', async () => {
    const reservationId = await confirmedPlan();
    await nextMonth();
    const results = await Promise.all([1, 2, 3, 4].map(() => extension.extend({ reservationId })));
    expect(results.every((result) => result.billingCycleCount <= 3)).toBe(true);
    expect(await extension.extend({ reservationId })).toMatchObject({ billingCycleCount: 3 });
    expect(await reservations.listAllocations(reservationId)).toHaveLength(12);
    await expectNoDrift(reservationId);
  });

  it('an added cycle is paid and released like any other renewal cycle', async () => {
    const reservationId = await confirmedPlan();
    await nextMonth();
    await extension.extend({ reservationId });
    await renewals.confirmCycle({ reservationId, billingCycle: 2, confirmationReference: 'pay-2', idempotencyKey: 'renew-2' });
    expect(await renewals.confirmCycle({ reservationId, billingCycle: 3, confirmationReference: 'pay-3', idempotencyKey: 'renew-3' }))
      .toMatchObject({ paidBillingCycles: [1, 2, 3], renewalReservedMinutes: 0 });
    await expectNoDrift(reservationId);
  });

  it('EG-N06 a plan that stopped renewing gets no further capacity', async () => {
    const reservationId = await confirmedPlan();
    await renewals.releaseCycles({ reservationId, fromBillingCycle: 2, reason: 'autoRenewDisabled', idempotencyKey: 'off' });
    await nextMonth();
    expect(await code(extension.extend({ reservationId }))).toBe('RENEWAL_CYCLE_RELEASED');
    await expectNoDrift(reservationId);
  });

  it('EG-N10 a plan bought without auto-renewal is never extended', async () => {
    const reservationId = await confirmedPlan('plan-once', false);
    await nextMonth();
    expect(await code(extension.extend({ reservationId }))).toBe('RENEWAL_CYCLE_NOT_RESERVED');
  });

  it('reports why a cycle cannot be reserved yet and writes nothing', async () => {
    const reservationId = await confirmedPlan();
    // The month passes but inventory has not been topped up.
    clock.set('2027-02-04T00:30:00.000Z');
    const result = await extension.extend({ reservationId });
    expect(result).toMatchObject({ billingCycleCount: 2, extensions: [], blocked: { code: 'CAPACITY_HORIZON_INSUFFICIENT' } });
    expect(await reservations.listAllocations(reservationId)).toHaveLength(8);
    await expectNoDrift(reservationId);
  });
});
