import '../testing/capacity-test-env.test-helper';

import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import type { CapacityInventoryConfig } from '../config';
import { BLOCK_REASON, CONFLICT_KIND, SNAPSHOT_SOURCE } from '../domain/constants';
import { PAYMENT_DISPOSITION, type PaymentDisposition } from '../domain/reservation-constants';
import { CapacityReservationError } from '../domain/reservation-errors';
import type { AllocationManifest } from '../domain/reservation-records';
import { CapacityReservationRepository, type BucketRef } from '../repositories/capacity-reservation.repository';
import type { TransactAction } from '../repositories/capacity-inventory.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { buildRequirements, FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationMigrationService } from './allocation-migration.service';
import { AllocationPlanningService, type PrepareAllocationInput } from './allocation-planning.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CAPACITY_METRIC, setCapacityMetricSink, type CapacityMetricName } from './capacity-metrics';
import { CapacityReservationService, type PaymentDispositionProvider } from './capacity-reservation.service';
import { CommitmentIntakeService, INTAKE_OUTCOME } from './commitment-intake.service';
import { ReservationAuditService } from './reservation-audit.service';
import { SupplyFenceService } from './supply-fence.service';

jest.setTimeout(120_000);

const store = createCapacityTestStore();
const POOL = 'pool-1';
const FROM = '2027-01-04';
const TO = '2027-03-10';

let clock: FakeClock;
let config: CapacityInventoryConfig;
let repository: CapacityReservationRepository;
let generation: CapacityGenerationService;
let intake: CommitmentIntakeService;
let catalog: FakeCatalog;
let planning: AllocationPlanningService;
let reservations: CapacityReservationService;
let fences: SupplyFenceService;
let audit: ReservationAuditService;
let disposition: PaymentDisposition;
let metrics: CapacityMetricName[];

const payments: PaymentDispositionProvider = { getDisposition: async () => disposition };

/** Fails the n-th reservation chunk transaction to simulate a crashed invocation. */
class CrashingRepository extends CapacityReservationRepository {
  crashAtChunk = Number.POSITIVE_INFINITY;
  chunks = 0;

  override async transact(actions: TransactAction[]): Promise<void> {
    const isChunk = actions.some((action) => String((action.Put?.Item as { SK?: string } | undefined)?.SK ?? '').startsWith('CHUNK#'));
    if (isChunk) {
      if (this.chunks >= this.crashAtChunk) throw new Error('simulated crash');
      this.chunks += 1;
    }
    return super.transact(actions);
  }
}

function wire(overrides: Partial<CapacityInventoryConfig> = {}, repo: CapacityReservationRepository = new CapacityReservationRepository()) {
  config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7, reservationMode: 'nonProduction', ...overrides });
  repository = repo;
  generation = new CapacityGenerationService(repository, config, clock);
  intake = new CommitmentIntakeService(repository, generation, config, clock);
  planning = new AllocationPlanningService(repository, catalog, config, clock, sequentialIds('manifest'));
  reservations = new CapacityReservationService(repository, config, clock, payments, sequentialIds('rsv'));
  fences = new SupplyFenceService(repository, config, clock, sequentialIds('fence'));
  audit = new ReservationAuditService(repository, config, clock);
}

beforeEach(async () => {
  await store.reset();
  // 06:00 on Monday 2027-01-04 in Asia/Kolkata.
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  catalog = new FakeCatalog();
  disposition = PAYMENT_DISPOSITION.UNKNOWN;
  metrics = [];
  setCapacityMetricSink({ record: (name) => metrics.push(name) });
  wire();
  await ingestAndGenerate(buildSupply());
});

afterAll(async () => {
  setCapacityMetricSink(undefined);
  await store.teardown();
});

async function ingestAndGenerate(supply: VendorCommitmentSupply) {
  const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: `evt-${supply.commitmentVersion}`, correlationId: 'corr' });
  expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
  expect((await generation.run(supply.capacityPoolId, result.revision as number, 600_000)).outcome).toBe('ready');
}

function prepareInput(overrides: Partial<Record<keyof PrepareAllocationInput, unknown>> = {}): PrepareAllocationInput {
  return {
    planId: 'plan-1',
    customerId: 'customer-1',
    communityId: 'community-1',
    offeringId: 'offering-1',
    vehicleType: 'sedan',
    visitWindowId: 'morning',
    planningStartDate: '2027-01-04',
    autoRenew: false,
    idempotencyKey: 'prepare-1',
    ...overrides,
  };
}

function holdInput(manifest: AllocationManifest, overrides: Record<string, unknown> = {}) {
  return {
    manifestId: manifest.manifestId,
    manifestChecksum: manifest.checksum,
    planId: manifest.planId,
    customerId: manifest.customerId,
    paymentAttemptId: `pay-${manifest.manifestId}`,
    paymentAssociation: 'none',
    idempotencyKey: `hold-${manifest.manifestId}`,
    ...overrides,
  };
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
    }
  }
  return { held, sold };
}

it('P3-T72 a read-only audit reports drift without writing a conflict', async () => {
  const manifest = await planning.prepare(prepareInput());
  await reservations.hold(holdInput(manifest));
  const target = (await repository.getBucket({ capacityPoolId: POOL, date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1300' }))!;
  await repository.transact([
    repository.bucketReplaceAction({ ...target, heldMinutes: 0, availableMinutes: 216, version: target.version + 1 }, target.version),
  ]);
  const before = await store.dump();
  const result = await audit.auditPool({ capacityPoolId: POOL, fromDate: FROM, toDate: '2027-01-31' }, { recordConflicts: false });
  expect(result.drift).toEqual([expect.objectContaining({ date: '2027-01-06', bucketHeldMinutes: 0, ownedHeldMinutes: 45 })]);
  expect(await store.dump()).toEqual(before);
  await audit.auditPool({ capacityPoolId: POOL, fromDate: FROM, toDate: '2027-01-31' });
  const conflicts = await repository.listPoolConflicts(POOL, 50);
  expect(conflicts.items.map((conflict) => conflict.kind)).toContain(CONFLICT_KIND.RESERVATION_BALANCE_DRIFT);
});

async function expectNoDrift() {
  const first = await audit.auditPool({ capacityPoolId: POOL, fromDate: FROM, toDate: '2027-02-28' });
  const second = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-03-01', toDate: TO });
  expect([...first.drift, ...second.drift]).toEqual([]);
}

describe(`capacity reservations (${store.mode})`, () => {
  it('P3-T20 prepares an immutable manifest from Catalog durations and replays it idempotently', async () => {
    const manifest = await planning.prepare(prepareInput());
    expect(manifest).toMatchObject({
      planId: 'plan-1',
      capacityPoolId: POOL,
      vendorId: 'vendor-1',
      offeringRevision: 3,
      billingPeriod: 'monthly',
      billingCycleCount: 1,
      totalServiceOccurrences: 4,
      totalCrewMinutes: 180,
      sourceInventoryRevision: 1,
      lineCount: 4,
      services: [expect.objectContaining({ serviceId: 'exterior-wash', durationMinutes: 45 })],
    });
    expect(manifest.checksum).toMatch(/^[0-9a-f]{64}$/);
    const { lines } = await planning.getManifest(manifest.manifestId);
    expect(lines.map((line) => line.serviceDate)).toEqual(['2027-01-06', '2027-01-15', '2027-01-22', '2027-02-01']);
    expect(lines.every((line) => line.requiredCrewMinutes === 45 && line.bucketAllocations[0].blockId === '0900-1300')).toBe(true);

    const replay = await planning.prepare(prepareInput());
    expect(replay.manifestId).toBe(manifest.manifestId);
    expect(catalog.calls).toHaveLength(1);
    expect(await rejectionCode(planning.prepare(prepareInput({ autoRenew: true })))).toBe('IDEMPOTENCY_CONFLICT');
    // Preparing reserves nothing.
    expect(await totals()).toEqual({ held: 0, sold: 0 });
  });

  it('P3-T21 refuses all reservation writes while reservations are disabled', async () => {
    wire({ reservationMode: 'disabled' });
    expect(await rejectionCode(planning.prepare(prepareInput()))).toBe('RESERVATIONS_DISABLED');
    expect(await rejectionCode(reservations.hold({}))).toBe('RESERVATIONS_DISABLED');
    expect(await rejectionCode(reservations.confirm({}))).toBe('RESERVATIONS_DISABLED');
    expect((await store.dump()).some((item) => item.PK.startsWith('CAPACITY_MANIFEST#'))).toBe(false);
  });

  it('P3-T22 holds every allocation atomically with ownership and starts expiry at HELD', async () => {
    const manifest = await planning.prepare(prepareInput());
    const held = await reservations.hold(holdInput(manifest));
    expect(held).toMatchObject({
      status: 'held',
      heldMinutes: 180,
      heldAllocations: 4,
      expectedAllocations: 4,
      holdExpiresAt: '2027-01-04T00:45:00.000Z',
    });
    expect(held).not.toHaveProperty('leaseToken');
    expect(held).not.toHaveProperty('leaseExpiresAt');
    expect(await bucket({ date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1300' })).toMatchObject({ heldMinutes: 45, availableMinutes: 171 });
    const allocations = await reservations.listAllocations(held.reservationId);
    expect(allocations.map((allocation) => allocation.status)).toEqual(['held', 'held', 'held', 'held']);
    expect(await totals()).toEqual({ held: 180, sold: 0 });
    await expectNoDrift();
    expect(await audit.auditReservation(held.reservationId)).toEqual([]);
    // Operational capacity is never released by DynamoDB TTL.
    expect((await store.dump()).filter((item) => 'ttl' in item)).toEqual([]);
    expect(metrics).toEqual(expect.arrayContaining([CAPACITY_METRIC.HOLD_STARTED, CAPACITY_METRIC.HOLD_SUCCEEDED]));
  });

  it('P3-T23 hold replays idempotently and a payment attempt owns at most one reservation', async () => {
    const manifest = await planning.prepare(prepareInput());
    const first = await reservations.hold(holdInput(manifest));
    const again = await reservations.hold(holdInput(manifest));
    expect(again.reservationId).toBe(first.reservationId);
    expect(await totals()).toEqual({ held: 180, sold: 0 });
    expect(await rejectionCode(reservations.hold(holdInput(manifest, { idempotencyKey: 'other-key' })))).toBe('PAYMENT_ATTEMPT_ALREADY_RESERVED');
    expect(await rejectionCode(reservations.hold(holdInput(manifest, { paymentAssociation: 'checkout' })))).toBe('IDEMPOTENCY_CONFLICT');
    expect((await reservations.getByPaymentAttempt(`pay-${manifest.manifestId}`)).reservationId).toBe(first.reservationId);
    expect((await reservations.listForPlan('plan-1')).items.map((item) => item.reservationId)).toEqual([first.reservationId]);
  });

  it('P3-T24 rejects a wrong checksum, a tampered manifest and a foreign plan without writing inventory', async () => {
    const manifest = await planning.prepare(prepareInput());
    expect(await rejectionCode(reservations.hold(holdInput(manifest, { manifestChecksum: '0'.repeat(64) })))).toBe('MANIFEST_CHECKSUM_MISMATCH');
    expect(await rejectionCode(reservations.hold(holdInput(manifest, { planId: 'plan-2' })))).toBe('MANIFEST_INVALID');
    const [line] = (await planning.getManifest(manifest.manifestId)).lines;
    await repository.transact([
      { Put: { TableName: process.env.DYNAMODB_TABLE_NAME as string, Item: { ...repository.manifestLineAction(line).Put!.Item as object, requiredCrewMinutes: 10 } } },
    ]);
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('MANIFEST_INVALID');
    expect(await totals()).toEqual({ held: 0, sold: 0 });
  });

  it('P3-T25 a supply change after preparation fails the hold and compensates every applied chunk', async () => {
    wire({ reservationChunkMaxWrites: 4 });
    const manifest = await planning.prepare(prepareInput());
    // Only the last line's bucket changes supply; earlier chunks apply and must be undone.
    const supply = buildSupply({
      commitmentVersion: 2,
      exceptions: [{ date: '2027-01-29', type: 'CLOSED' } as never],
    });
    await ingestAndGenerate(supply).catch(async () => {
      await ingestAndGenerate(buildSupply({ commitmentVersion: 2, operationalBufferPercent: 20 }));
    });
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('INVENTORY_REVISION_CHANGED');
    const reservationId = (await repository.getReservationIdForAttempt(`pay-${manifest.manifestId}`))!;
    const failed = await repository.getReservation(reservationId);
    expect(failed).toMatchObject({ status: 'failed', failureCode: 'INVENTORY_REVISION_CHANGED', heldMinutes: 0 });
    expect(await totals()).toEqual({ held: 0, sold: 0 });
    await expectNoDrift();
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('INVENTORY_REVISION_CHANGED');
  });

  it('P3-T26 holds are refused while a new revision is pending and never use unpublished inventory', async () => {
    const manifest = await planning.prepare(prepareInput());
    await intake.ingest({ supply: buildSupply({ commitmentVersion: 2, operationalBufferPercent: 20 }), source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-2' });
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('INVENTORY_GENERATION_IN_PROGRESS');
    expect(await rejectionCode(planning.prepare(prepareInput({ idempotencyKey: 'prepare-2' })))).toBe('INVENTORY_GENERATION_IN_PROGRESS');
    expect(await totals()).toEqual({ held: 0, sold: 0 });
  });

  it('P3-T27 regeneration preserves held and sold minutes and keeps balances consistent', async () => {
    const manifest = await planning.prepare(prepareInput());
    await reservations.hold(holdInput(manifest));
    await ingestAndGenerate(buildSupply({ commitmentVersion: 2, operationalBufferPercent: 20 }));
    expect(await bucket({ date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1300' })).toMatchObject({
      sellableMinutes: 192,
      heldMinutes: 45,
      availableMinutes: 147,
    });
    expect(await totals()).toEqual({ held: 180, sold: 0 });
    await expectNoDrift();
  });

  it('P3-T28 concurrent holds for the last minutes: exactly one wins and the loser leaves nothing behind', async () => {
    catalog.requirements = buildRequirements({
      services: [{ serviceId: 'detail', name: 'Detail', categoryId: 'car-wash', visitsPerPeriod: 1, durationMinutes: 200 }],
      visitWindow: { ...buildRequirements().visitWindow, preferredDays: ['MON'] },
    });
    const first = await planning.prepare(prepareInput({ planId: 'plan-a', idempotencyKey: 'prepare-a' }));
    const second = await planning.prepare(prepareInput({ planId: 'plan-b', idempotencyKey: 'prepare-b' }));
    const results = await Promise.allSettled([reservations.hold(holdInput(first)), reservations.hold(holdInput(second))]);
    const won = results.filter((result) => result.status === 'fulfilled');
    const lost = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0].reason as CapacityReservationError).reservationCode).toBe('CAPACITY_UNAVAILABLE');
    expect(await bucket({ date: '2027-01-18', crewId: 'crew-a', blockId: '0900-1300' })).toMatchObject({ heldMinutes: 200, availableMinutes: 16 });
    await expectNoDrift();
  });

  it('P3-T29 confirm classifies paid cycles as confirmed and future cycles as renewal-reserved, idempotently', async () => {
    const manifest = await planning.prepare(prepareInput({ autoRenew: true }));
    expect(manifest.billingCycleCount).toBe(2);
    const held = await reservations.hold(holdInput(manifest));
    expect(await rejectionCode(reservations.confirm({ reservationId: held.reservationId, paymentAttemptId: 'other', confirmationReference: 'order-1', paidBillingCycles: [1], idempotencyKey: 'c1' }))).toBe('PAYMENT_ATTEMPT_MISMATCH');
    expect(await rejectionCode(reservations.confirm({ reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, confirmationReference: 'order-1', paidBillingCycles: [2], idempotencyKey: 'c1' }))).toBe('VALIDATION_ERROR');
    expect(await rejectionCode(reservations.confirm({ reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, confirmationReference: 'order-1', paidBillingCycles: [1, 2, 3], idempotencyKey: 'c1' }))).toBe('VALIDATION_ERROR');

    const input = { reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, confirmationReference: 'order-1', paidBillingCycles: [1], idempotencyKey: 'c1' };
    const confirmed = await reservations.confirm(input);
    expect(confirmed).toMatchObject({ status: 'confirmed', heldMinutes: 0, confirmedMinutes: 180, renewalReservedMinutes: 180, confirmedAllocations: 4, renewalReservedAllocations: 4 });
    expect(await reservations.confirm(input)).toMatchObject({ status: 'confirmed', version: confirmed.version });
    expect(await rejectionCode(reservations.confirm({ ...input, confirmationReference: 'order-2', idempotencyKey: 'c2' }))).toBe('RESERVATION_ALREADY_CONFIRMED');
    expect(await totals()).toEqual({ held: 0, sold: 360 });
    const renewalBucket = (await reservations.listAllocations(held.reservationId)).find((allocation) => allocation.billingCycle === 2)!;
    expect(await bucket(renewalBucket)).toMatchObject({ soldMinutes: 45, renewalReservedMinutes: 45 });
    await expectNoDrift();
    expect(await rejectionCode(reservations.release({ reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, reason: 'paymentFailed', idempotencyKey: 'r1' }))).toBe('RESERVATION_ALREADY_CONFIRMED');
  });

  it('P3-T30 release returns every minute, is idempotent, and blocks later confirmation', async () => {
    const manifest = await planning.prepare(prepareInput());
    const held = await reservations.hold(holdInput(manifest));
    const input = { reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, reason: 'paymentFailed', idempotencyKey: 'r1' };
    expect(await rejectionCode(reservations.release({ ...input, reason: 'holdExpired' }))).toBe('VALIDATION_ERROR');
    const released = await reservations.release(input);
    expect(released).toMatchObject({ status: 'released', releaseReason: 'paymentFailed', releasedMinutes: 180, heldMinutes: 0 });
    expect(await reservations.release(input)).toMatchObject({ status: 'released', version: released.version });
    expect(await rejectionCode(reservations.release({ ...input, idempotencyKey: 'r2' }))).toBe('RESERVATION_RELEASED');
    expect(await rejectionCode(reservations.confirm({ reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, confirmationReference: 'o', paidBillingCycles: [1], idempotencyKey: 'c' }))).toBe('RESERVATION_RELEASED');
    expect(await totals()).toEqual({ held: 0, sold: 0 });
    expect(await bucket({ date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1300' })).toMatchObject({ availableMinutes: 216, status: 'active' });
    await expectNoDrift();
  });

  it('P3-T31 expiry releases non-payment holds but never a checkout hold without a verified payment disposition', async () => {
    const plain = await reservations.hold(holdInput(await planning.prepare(prepareInput())));
    const checkout = await reservations.hold(
      holdInput(await planning.prepare(prepareInput({ planId: 'plan-2', idempotencyKey: 'prepare-2' })), { paymentAssociation: 'checkout' }),
    );
    expect(await reservations.expireDue(10)).toEqual({ expired: 0, deferred: 0, skipped: 0 });
    clock.advance(16 * 60_000);
    expect(await reservations.expireDue(10)).toEqual({ expired: 1, deferred: 1, skipped: 0 });
    expect(await reservations.get(plain.reservationId)).toMatchObject({ status: 'expired', releaseReason: 'holdExpired' });
    expect(await reservations.get(checkout.reservationId)).toMatchObject({ status: 'held', lastPaymentDisposition: 'unknown', heldMinutes: 180 });
    expect(metrics).toContain(CAPACITY_METRIC.EXPIRY_DEFERRED_PAYMENT_UNKNOWN);
    // Deferred holds are re-checked later, not hammered.
    expect(await reservations.expireDue(10)).toEqual({ expired: 0, deferred: 0, skipped: 0 });

    clock.advance(6 * 60_000);
    disposition = PAYMENT_DISPOSITION.FAILED;
    expect(await reservations.expireDue(10)).toEqual({ expired: 1, deferred: 0, skipped: 0 });
    expect(await totals()).toEqual({ held: 0, sold: 0 });
    await expectNoDrift();
  });

  it('P3-T32 a late but verified payment can still confirm a hold past its expiry time until expiry acquires it', async () => {
    const held = await reservations.hold(holdInput(await planning.prepare(prepareInput()), { paymentAssociation: 'checkout' }));
    clock.advance(30 * 60_000);
    await reservations.expireDue(10);
    const confirmed = await reservations.confirm({ reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, confirmationReference: 'order-late', paidBillingCycles: [1], idempotencyKey: 'c' });
    expect(confirmed.status).toBe('confirmed');
    expect(await totals()).toEqual({ held: 0, sold: 180 });
  });

  it('P3-T33 an interrupted hold is compensated by recovery once its lease expires', async () => {
    const crashing = new CrashingRepository();
    crashing.crashAtChunk = 1;
    wire({ reservationChunkMaxWrites: 4 }, crashing);
    const manifest = await planning.prepare(prepareInput());
    await expect(reservations.hold(holdInput(manifest))).rejects.toThrow('simulated crash');
    const reservationId = (await repository.getReservationIdForAttempt(`pay-${manifest.manifestId}`))!;
    expect(await repository.getReservation(reservationId)).toMatchObject({ status: 'holding', appliedChunks: 1, heldMinutes: 90 });
    expect(await totals()).toEqual({ held: 90, sold: 0 });
    // A replay while the lease is live reports progress without taking over.
    expect((await reservations.hold(holdInput(manifest))).status).toBe('holding');

    wire({ reservationChunkMaxWrites: 4 });
    expect(await reservations.recoverDue(10)).toEqual({ resumed: 0, compensated: 0, skipped: 0 });
    clock.advance(61_000);
    expect(await reservations.recoverDue(10)).toEqual({ resumed: 0, compensated: 1, skipped: 0 });
    expect(await repository.getReservation(reservationId)).toMatchObject({ status: 'failed', heldMinutes: 0, releasedMinutes: 90 });
    expect(await totals()).toEqual({ held: 0, sold: 0 });
    await expectNoDrift();
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('RESERVATION_FAILED');
  });

  it('P3-T34 an interrupted confirmation rolls forward exactly once', async () => {
    const crashing = new CrashingRepository();
    wire({ reservationChunkMaxWrites: 4 }, crashing);
    const held = await reservations.hold(holdInput(await planning.prepare(prepareInput())));
    crashing.crashAtChunk = crashing.chunks + 1;
    const input = { reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, confirmationReference: 'order-1', paidBillingCycles: [1], idempotencyKey: 'c1' };
    await expect(reservations.confirm(input)).rejects.toThrow('simulated crash');
    expect(await totals()).toEqual({ held: 90, sold: 90 });
    expect(await rejectionCode(reservations.confirm(input))).toBe('RESERVATION_IN_PROGRESS');

    crashing.crashAtChunk = Number.POSITIVE_INFINITY;
    clock.advance(61_000);
    expect(await reservations.confirm(input)).toMatchObject({ status: 'confirmed', confirmedMinutes: 180, heldMinutes: 0 });
    expect(await totals()).toEqual({ held: 0, sold: 180 });
    expect(await audit.auditReservation(held.reservationId)).toEqual([]);
    await expectNoDrift();
  });

  it('P3-T35 a supply fence blocks new holds atomically, reports committed ownership and expires on its own', async () => {
    const before = await reservations.hold(holdInput(await planning.prepare(prepareInput())));
    const manifest = await planning.prepare(prepareInput({ planId: 'plan-2', idempotencyKey: 'prepare-2' }));
    const fenceInput = { capacityPoolId: POOL, commitmentId: 'commitment-1', expectedCommitmentVersion: 2, fromDate: '2027-01-04', toDate: '2027-01-31', idempotencyKey: 'fence-1' };
    const { fence, impact } = await fences.acquire(fenceInput);
    expect(impact).toMatchObject({ affectedAllocations: 3, affectedCrewMinutes: 135, affectedReservationIds: [before.reservationId] });
    expect((await fences.acquire(fenceInput)).fence.fenceId).toBe(fence.fenceId);
    expect(await rejectionCode(fences.acquire({ ...fenceInput, idempotencyKey: 'fence-2' }))).toBe('SUPPLY_CHANGE_IN_PROGRESS');

    // The fence is enforced inside the hold transaction even if the pre-check read is stale.
    const fenced = await repository.getPool(POOL);
    jest.spyOn(repository, 'getPool').mockResolvedValueOnce({ ...fenced!, supplyFenceId: undefined, supplyFenceExpiresAt: undefined });
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('SUPPLY_CHANGE_IN_PROGRESS');
    expect(await totals()).toEqual({ held: 180, sold: 0 });

    clock.advance(301_000);
    expect(await fences.recoverExpired(10)).toEqual({ closed: 1 });
    expect(await repository.getFence(POOL, fence.fenceId)).toMatchObject({ status: 'expired' });
    const conflicts = await repository.listPoolConflicts(POOL, 50);
    expect(conflicts.items.some((conflict) => conflict.kind === CONFLICT_KIND.STUCK_SUPPLY_FENCE)).toBe(true);
    const retry = await planning.prepare(prepareInput({ planId: 'plan-3', idempotencyKey: 'prepare-3' }));
    expect((await reservations.hold(holdInput(retry))).status).toBe('held');
  });

  it('P3-T36 a released fence lets holds resume', async () => {
    const manifest = await planning.prepare(prepareInput());
    const { fence } = await fences.acquire({ capacityPoolId: POOL, commitmentId: 'commitment-1', expectedCommitmentVersion: 2, fromDate: FROM, toDate: FROM, idempotencyKey: 'f' });
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('SUPPLY_CHANGE_IN_PROGRESS');
    expect(await fences.release({ capacityPoolId: POOL, fenceId: fence.fenceId, outcome: 'aborted' })).toMatchObject({ status: 'aborted' });
    expect((await repository.getPool(POOL))?.supplyFenceId).toBeUndefined();
    const retry = await planning.prepare(prepareInput({ idempotencyKey: 'prepare-again' }));
    expect((await reservations.hold(holdInput(retry))).status).toBe('held');
  });

  it('P3-T37 withdrawn supply strands ownership until migration moves it onto replacement supply', async () => {
    const held = await reservations.hold(holdInput(await planning.prepare(prepareInput())));
    await ingestAndGenerate(buildSupply({ commitmentVersion: 2, workingIntervals: [{ startTime: '09:00', endTime: '11:00' }], breakIntervals: [] }));
    const old = await bucket({ date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1300' });
    expect(old).toMatchObject({ retired: true, heldMinutes: 45, deficitMinutes: 45 });
    const replacement = await bucket({ date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1100' });
    expect(replacement?.blockReasons).toContain(BLOCK_REASON.PENDING_ALLOCATION_MIGRATION);
    expect(replacement?.availableMinutes).toBe(0);

    const migration = new AllocationMigrationService(repository, generation, clock);
    const allocations = await reservations.listAllocations(held.reservationId);
    const target = allocations.find((allocation) => allocation.date === '2027-01-06')!;
    const moved = await migration.migrate({ reservationId: held.reservationId, ordinal: target.ordinal, part: target.part, reason: 'supply reduced' });
    expect(moved).toMatchObject({ status: 'completed', toBucket: { blockId: '0900-1100' }, crewMinutes: 45 });
    expect(await bucket({ date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1300' })).toMatchObject({ heldMinutes: 0, deficitMinutes: 0 });
    expect(await bucket({ date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1100' })).toMatchObject({ heldMinutes: 45 });
    await expectNoDrift();

    const pool = (await repository.getPool(POOL))!;
    expect((await generation.run(POOL, pool.desiredInventoryRevision, 600_000)).outcome).toBe('ready');
    const cleared = await bucket({ date: '2027-01-06', crewId: 'crew-a', blockId: '0900-1100' });
    expect(cleared).toMatchObject({ status: 'active', heldMinutes: 45, availableMinutes: 108 - 45 });
    expect(await rejectionCode(migration.migrate({ reservationId: held.reservationId, ordinal: target.ordinal, part: target.part, reason: 'again' }))).toBe('VALIDATION_ERROR');
    await expectNoDrift();
  });
});
