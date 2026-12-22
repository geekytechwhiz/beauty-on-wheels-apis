/* eslint-disable mvrx/no-direct-dynamodb -- test-only: replays store changes as DynamoDB stream records */
import '../testing/capacity-test-env.test-helper';

import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import type { BatchGetCommandOutput } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import { loadCapacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { BLOCK_REASON, SNAPSHOT_SOURCE } from '../domain/constants';
import type { PackageAvailabilityRequirements } from '../domain/package-availability';
import { CapacityReservationError } from '../domain/reservation-errors';
import type { AllocationManifest } from '../domain/reservation-records';
import { createPackageAvailabilityStreamHandler } from '../handlers/package-availability-stream';
import type { CatalogAllocationRequirements } from '../integrations/catalog-requirements.client';
import { CapacityActivationRepository } from '../repositories/capacity-activation.repository';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { PackageAvailabilityRepository, PUBLISH_OUTCOME } from '../repositories/package-availability.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { buildRequirements, FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationPlanningService } from './allocation-planning.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CAPACITY_METRIC, setCapacityMetricSink, type CapacityMetricName } from './capacity-metrics';
import { CapacityReservationService } from './capacity-reservation.service';
import { CommitmentIntakeService, INTAKE_OUTCOME } from './commitment-intake.service';
import { PackageAvailabilityService } from './package-availability.service';
import { SupplyFenceService } from './supply-fence.service';

jest.setTimeout(180_000);

type Item = Record<string, unknown> & { PK: string; SK: string };

const store = createCapacityTestStore();
const POOL = 'pool-1';

let clock: FakeClock;
let timerValue: number;
let config: CapacityInventoryConfig;
let repository: CapacityReservationRepository;
let availabilityRepository: PackageAvailabilityRepository;
let generation: CapacityGenerationService;
let intake: CommitmentIntakeService;
let catalog: FakeCatalog;
let planning: AllocationPlanningService;
let reservations: CapacityReservationService;
let fences: SupplyFenceService;
let service: PackageAvailabilityService;
let metrics: CapacityMetricName[];
let snapshot: Map<string, Item>;
let sequence: number;

const timer = { now: () => timerValue };

function wire(overrides: Partial<CapacityInventoryConfig> = {}, discoveryOverrides: Partial<CapacityInventoryConfig> = {}) {
  config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7, reservationMode: 'nonProduction', ...overrides });
  repository = new CapacityReservationRepository();
  availabilityRepository = new PackageAvailabilityRepository();
  generation = new CapacityGenerationService(repository, config, clock);
  intake = new CommitmentIntakeService(repository, generation, config, clock);
  service = new PackageAvailabilityService(availabilityRepository, { ...config, ...discoveryOverrides }, clock, timer, sequentialIds('lease'));
  planning = new AllocationPlanningService(repository, catalog, config, clock, sequentialIds('manifest'), service);
  reservations = new CapacityReservationService(repository, config, clock, { getDisposition: async () => 'unknown' }, sequentialIds('rsv'));
  fences = new SupplyFenceService(repository, config, clock, sequentialIds('fence'));
}

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  timerValue = 0;
  sequence = 0;
  catalog = new FakeCatalog();
  metrics = [];
  setCapacityMetricSink({ record: (name, value) => { for (let index = 0; index < Math.max(1, value); index += 1) metrics.push(name); } });
  wire();
  await ingestAndGenerate(buildSupply());
  snapshot = index(await store.dump());
});

afterAll(async () => {
  setCapacityMetricSink(undefined);
  await store.teardown();
});

async function ingestAndGenerate(supply: VendorCommitmentSupply) {
  const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: `evt-${supply.capacityPoolId}-${supply.commitmentVersion}`, correlationId: 'corr' });
  expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
  expect((await generation.run(supply.capacityPoolId, result.revision as number, 600_000)).outcome).toBe('ready');
}

// ---------------------------------------------------------------------------
// Change data capture: replays store changes as NEW_AND_OLD_IMAGES stream records.
// ---------------------------------------------------------------------------

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object).sort().map((key) => `${key}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function index(items: Item[]): Map<string, Item> {
  return new Map(items.map((item) => [`${item.PK}\u0000${item.SK}`, item]));
}

function record(oldImage: Item | undefined, newImage: Item | undefined): DynamoDBRecord {
  sequence += 1;
  return {
    eventName: !oldImage ? 'INSERT' : !newImage ? 'REMOVE' : 'MODIFY',
    dynamodb: {
      SequenceNumber: String(sequence).padStart(10, '0'),
      ...(oldImage ? { OldImage: marshall(oldImage, { removeUndefinedValues: true }) as never } : {}),
      ...(newImage ? { NewImage: marshall(newImage, { removeUndefinedValues: true }) as never } : {}),
    },
  };
}

async function changes(): Promise<DynamoDBStreamEvent> {
  const current = index(await store.dump());
  const records: DynamoDBRecord[] = [];
  for (const [key, item] of current) {
    const previous = snapshot.get(key);
    if (!previous || stable(previous) !== stable(item)) records.push(record(previous, item));
  }
  for (const [key, previous] of snapshot) if (!current.has(key)) records.push(record(previous, undefined));
  snapshot = current;
  return { Records: records };
}

async function deliver() {
  return createPackageAvailabilityStreamHandler(() => service)(await changes());
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Every Monday is a visit: four 45-minute slots per bucket give an exact count of four. */
function mondays(overrides: Partial<CatalogAllocationRequirements> = {}): CatalogAllocationRequirements {
  return buildRequirements({
    services: [{ serviceId: 'exterior-wash', name: 'Exterior wash', categoryId: 'car-wash', visitsPerPeriod: 5, durationMinutes: 45 }],
    visitWindow: { ...buildRequirements().visitWindow, preferredDays: ['MON'] },
    ...overrides,
  });
}

/** One visit fills a whole morning bucket, four weekday visits per cycle: feasible in every monthly cycle. */
function fullMornings(): CatalogAllocationRequirements {
  return buildRequirements({
    services: [{ serviceId: 'detail', name: 'Detail', categoryId: 'car-wash', visitsPerPeriod: 4, durationMinutes: 216 }],
    visitWindow: { ...buildRequirements().visitWindow, visitWindowId: 'weekday-morning', preferredDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'] },
  });
}

function request(profiles: PackageAvailabilityRequirements[] = [buildRequirements()], overrides: Record<string, unknown> = {}) {
  return { communityId: 'community-1', autoRenew: false, profiles, ...overrides };
}

async function availability(profiles?: PackageAvailabilityRequirements[], overrides: Record<string, unknown> = {}) {
  return (await service.getPackageAvailability(request(profiles, overrides))).results;
}

async function first(profiles?: PackageAvailabilityRequirements[], overrides: Record<string, unknown> = {}) {
  return (await availability(profiles, overrides))[0];
}

let planCounter = 0;

async function checkout(requirements: CatalogAllocationRequirements = buildRequirements(), autoRenew = false) {
  catalog.requirements = requirements;
  planCounter += 1;
  const manifest = await planning.prepare({
    planId: `plan-${planCounter}`,
    customerId: `customer-${planCounter}`,
    communityId: 'community-1',
    offeringId: requirements.packageId,
    vehicleType: requirements.vehicleType,
    visitWindowId: requirements.visitWindow.visitWindowId,
    planningStartDate: '2027-01-04',
    autoRenew,
    idempotencyKey: `prepare-${planCounter}`,
  });
  return reservations.hold(holdInput(manifest));
}

function holdInput(manifest: AllocationManifest) {
  return {
    manifestId: manifest.manifestId,
    manifestChecksum: manifest.checksum,
    planId: manifest.planId,
    customerId: manifest.customerId,
    paymentAttemptId: `pay-${manifest.manifestId}`,
    paymentAssociation: 'none',
    idempotencyKey: `hold-${manifest.manifestId}`,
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

function nonProjection(items: Item[]): Item[] {
  // Projection bookkeeping only: projections, pool watermarks and the Phase 6 community sweep registry.
  return items.filter(
    (item) =>
      item.entityType !== 'PackageAvailabilityProjection' &&
      item.entityType !== 'InventoryAvailabilityWatermark' &&
      item.entityType !== 'AvailabilityCommunityRegistration',
  );
}

async function projections(): Promise<Item[]> {
  return (await store.dump()).filter((item) => item.entityType === 'PackageAvailabilityProjection');
}

async function onlyProjection() {
  const [projection] = await availabilityRepository.listCommunityProjections('community-1', '2027-01-01');
  return projection;
}

async function drainWork() {
  return service.processDueWork(600_000);
}

async function exhaustMondays() {
  for (const date of ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25', '2027-02-01']) {
    const target = (await repository.getBucket({ capacityPoolId: POOL, date, crewId: 'crew-a', blockId: '0900-1300' }))!;
    await repository.transact([
      repository.bucketReplaceAction({ ...target, heldMinutes: 216, availableMinutes: 0, version: target.version + 1 }, target.version),
    ]);
  }
}

describe(`package availability (${store.mode})`, () => {
  it('P5-T20 discovery and checkout agree: the advertised exact count is exactly what checkout can hold', async () => {
    expect(await first([mondays()])).toMatchObject({ status: 'available', availableSubscriptions: 4, countClassification: 'exact', source: 'onDemand' });
    for (let index = 0; index < 4; index += 1) expect((await checkout(mondays())).status).toBe('held');
    expect(await rejectionCode(checkout(mondays()))).toBe('CAPACITY_UNAVAILABLE');
    await deliver();
    expect(await first([mondays()])).toMatchObject({ status: 'soldOut', availableSubscriptions: 0, countClassification: 'exact' });
  });

  it('P5-T20b a greedy-limited count is a lower bound that checkout reproduces exactly', async () => {
    const result = await first();
    expect(result).toMatchObject({ status: 'available', availableSubscriptions: 12, countClassification: 'feasibleLowerBound', planningStartDate: '2027-01-04', planningEndDateExclusive: '2027-02-04' });
    for (let index = 0; index < 12; index += 1) expect((await checkout()).status).toBe('held');
    expect(await rejectionCode(checkout())).toBe('ALLOCATION_SEARCH_EXHAUSTED');
  });

  it('P5-T21 discovery is side-effect free: no holds, manifests, reservations, idempotency or bucket writes', async () => {
    const before = nonProjection(await store.dump());
    await availability([buildRequirements(), mondays({ packageId: 'offering-1', visitWindow: { ...mondays().visitWindow, visitWindowId: 'mon' } })]);
    const after = await store.dump();
    expect(nonProjection(after).map(stable).sort()).toEqual(before.map(stable).sort());
    expect(after.some((item) => /^CAPACITY_(MANIFEST|RESERVATION|IDEMPOTENCY|PLAN)#/.test(item.PK))).toBe(false);
    expect(await projections()).toHaveLength(2);
  });

  it('P5-T22 a hold invalidates through the stream and the next read reflects it', async () => {
    expect((await first([mondays()])).availableSubscriptions).toBe(4);
    await checkout(mondays());
    const { batchItemFailures } = await deliver();
    expect(batchItemFailures).toEqual([]);
    expect(metrics).toContain(CAPACITY_METRIC.AVAILABILITY_INVALIDATED);
    const projection = await onlyProjection();
    expect(projection.invalidationSeq).toBeGreaterThan(projection.publishedInvalidationSeq);
    expect(await first([mondays()])).toMatchObject({ availableSubscriptions: 3, countClassification: 'exact', source: 'onDemand' });
  });

  it('P5-T23 a release restores availability', async () => {
    await first([mondays()]);
    const held = await checkout(mondays());
    await deliver();
    expect((await first([mondays()])).availableSubscriptions).toBe(3);
    await reservations.release({ reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, reason: 'paymentFailed', idempotencyKey: 'release-1' });
    await deliver();
    expect((await first([mondays()])).availableSubscriptions).toBe(4);
  });

  it('P5-T24 confirming a hold changes no feasibility input, so it does not invalidate', async () => {
    const held = await checkout(mondays());
    await deliver();
    await first([mondays()]);
    const before = await onlyProjection();
    await reservations.confirm({ reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, confirmationReference: 'order-1', paidBillingCycles: [1], idempotencyKey: 'confirm-1' });
    await deliver();
    const after = await onlyProjection();
    expect(after.invalidationSeq).toBe(before.invalidationSeq);
    expect(metrics).toContain(CAPACITY_METRIC.AVAILABILITY_INVALIDATION_SKIPPED);
    expect(await first([mondays()])).toMatchObject({ availableSubscriptions: 3, source: 'projection' });
  });

  it('P5-T25 a fresh projection is served without re-evaluating', async () => {
    await first([mondays()]);
    metrics = [];
    expect(await first([mondays()])).toMatchObject({ source: 'projection', availableSubscriptions: 4, calculatedAt: '2027-01-04T00:30:00.000Z', freshUntil: '2027-01-04T00:32:00.000Z' });
    expect(metrics).toContain(CAPACITY_METRIC.AVAILABILITY_PROJECTION_HIT);
    expect(metrics).not.toContain(CAPACITY_METRIC.AVAILABILITY_ON_DEMAND);
  });

  it('P5-T26 a moved inventory watermark makes a projection stale even before its maximum age', async () => {
    await first([mondays()]);
    await availabilityRepository.bumpWatermark(POOL, clock.now().toISOString());
    expect((await first([mondays()])).source).toBe('onDemand');
    expect((await first([mondays()])).source).toBe('projection');
  });

  it('P5-T27 freshness: refresh-ahead after 60 s, never served after 120 s', async () => {
    await first([mondays()]);
    clock.advance(61_000);
    expect((await first([mondays()])).source).toBe('projection');
    expect((await onlyProjection()).workDueAt).toBe('2027-01-04T00:31:01.000Z');
    clock.advance(60_000);
    expect((await first([mondays()])).source).toBe('onDemand');
  });

  it('P5-T28 on-demand evaluation is bounded; the rest is queued and recomputed by the worker', async () => {
    wire({}, { availabilityMaxOnDemandEvaluations: 1 });
    const allDay = buildRequirements({ visitWindow: { visitWindowId: 'allday', label: 'All day', allDay: true, preferredDays: ['MON', 'WED', 'FRI'] } });
    const results = await availability([mondays(), allDay]);
    expect(results.map((result) => [result.status, result.source, result.reasonCode])).toEqual([
      ['available', 'onDemand', undefined],
      ['unknown', 'none', 'projectionPending'],
    ]);
    expect(results[1].availableSubscriptions).toBeUndefined();
    expect(await drainWork()).toMatchObject({ claimed: 1, published: 1 });
    expect((await availability([mondays(), allDay])).map((result) => result.source)).toEqual(['projection', 'projection']);
  });

  it('P5-T29 callers can lower but never raise the on-demand budget', async () => {
    wire({}, { availabilityMaxOnDemandEvaluations: 1 });
    const allDay = buildRequirements({ visitWindow: { visitWindowId: 'allday', label: 'All day', allDay: true, preferredDays: ['MON'] } });
    expect((await availability([mondays(), allDay], { maxOnDemandEvaluations: 25 })).map((result) => result.source)).toEqual(['onDemand', 'none']);
    await store.reset();
    await ingestAndGenerate(buildSupply());
    expect((await availability([mondays()], { maxOnDemandEvaluations: 0 })).map((result) => result.status)).toEqual(['unknown']);
  });

  it('P5-T30 rejects oversized, cross-community and malformed requests', async () => {
    const tooMany = Array.from({ length: 26 }, () => buildRequirements());
    expect(await rejectionCode(service.getPackageAvailability(request(tooMany)))).toBe('VALIDATION_ERROR');
    const services = Array.from({ length: 11 }, (_, index) => ({ serviceId: `s${index}`, name: 'S', categoryId: 'c', visitsPerPeriod: 1, durationMinutes: 30 }));
    expect(await rejectionCode(service.getPackageAvailability(request([buildRequirements({ services })])))).toBe('VALIDATION_ERROR');
    expect(await rejectionCode(service.getPackageAvailability(request([buildRequirements({ sales: { ...buildRequirements().sales, communityId: 'community-2' } })])))).toBe('VALIDATION_ERROR');
    expect(await rejectionCode(service.getPackageAvailability(request(undefined, { requestedStartDate: '04/01/2027' })))).toBe('VALIDATION_ERROR');
    expect(await rejectionCode(service.getPackageAvailability(request([{ ...buildRequirements(), services: [{ ...buildRequirements().services[0], durationMinutes: -5 }] }])))).toBe('VALIDATION_ERROR');
    expect(await rejectionCode(service.getPackageAvailability({ communityId: 'community-1', profiles: [buildRequirements()] }))).toBe('VALIDATION_ERROR');
  });

  it('P5-T31 one failing profile becomes unknown without failing the batch', async () => {
    const evaluate = service.evaluate.bind(service);
    jest.spyOn(service, 'evaluate').mockImplementation(async (requirements, ...rest) => {
      if (requirements.visitWindow.visitWindowId === 'broken') throw new Error('boom');
      return evaluate(requirements, ...rest);
    });
    const broken = buildRequirements({ visitWindow: { ...buildRequirements().visitWindow, visitWindowId: 'broken' } });
    const results = await availability([mondays(), broken]);
    expect(results.map((result) => [result.status, result.reasonCode])).toEqual([
      ['available', undefined],
      ['unknown', 'evaluationFailed'],
    ]);
  });

  it('P5-T32 vehicles with identical requirements share one profile, evaluation and projection', async () => {
    const results = await availability([mondays({ vehicleType: 'sedan' }), mondays({ vehicleType: 'suv' })]);
    expect(results.map((result) => result.vehicleType)).toEqual(['sedan', 'suv']);
    expect(results[0].availabilityProfileHash).toBe(results[1].availabilityProfileHash);
    expect(results.map((result) => result.availableSubscriptions)).toEqual([4, 4]);
    expect(metrics.filter((name) => name === CAPACITY_METRIC.AVAILABILITY_ON_DEMAND)).toHaveLength(1);
    expect(await projections()).toHaveLength(1);
  });

  it('P5-T33 worker leases are exclusive, expired leases are taken over and the stale worker is fenced out', async () => {
    wire({}, { availabilityMaxOnDemandEvaluations: 0 });
    await availability([mondays()]);
    const [due] = await availabilityRepository.listDueWork(clock.now().toISOString(), 10);
    const now = clock.now().toISOString();
    const leaseUntil = new Date(clock.now().getTime() + 60_000).toISOString();
    const claims = await Promise.all([
      availabilityRepository.claimLease(due, 'token-a', now, leaseUntil),
      availabilityRepository.claimLease(due, 'token-b', now, leaseUntil),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const winner = claims[0] ? 'token-a' : 'token-b';
    clock.advance(61_000);
    const takeoverAt = clock.now().toISOString();
    expect(await availabilityRepository.claimLease(due, 'token-c', takeoverAt, new Date(clock.now().getTime() + 60_000).toISOString())).toBe(true);
    const evaluation = await service.evaluate(due.requirements, due.planningStartDate, due.autoRenew);
    const publish = (token: string, started: string) =>
      availabilityRepository.publish(due, {
        result: { status: evaluation.status, availableSubscriptions: evaluation.availableSubscriptions, countClassification: evaluation.countClassification, evaluationLimit: 20, inventoryMode: 'shadow', signals: evaluation.signals },
        dependencyPoolIds: evaluation.dependencyPoolIds,
        sourceWatermarks: evaluation.provenance,
        evaluationStartedAt: started,
        calculatedAt: takeoverAt,
        observedSeq: due.invalidationSeq,
        leaseToken: token,
        ttl: 0,
      });
    expect(await publish(winner, now)).toBe(PUBLISH_OUTCOME.LEASE_LOST);
    expect(metrics).not.toContain(CAPACITY_METRIC.AVAILABILITY_STALE_WORKER_DROPPED);
    expect(await publish('token-c', takeoverAt)).toBe(PUBLISH_OUTCOME.PUBLISHED);
    const stored = await onlyProjection();
    expect(stored).toMatchObject({ publishedInvalidationSeq: stored.invalidationSeq, attempts: 0 });
    expect(stored.leaseToken).toBeUndefined();
    expect(await availabilityRepository.listDueWork(clock.now().toISOString(), 10)).toEqual([]);
  });

  it('P5-T34 an older evaluation never overwrites a newer published result', async () => {
    await first([mondays()]);
    const projection = await onlyProjection();
    const outcome = await availabilityRepository.publish(projection, {
      result: { status: 'soldOut', availableSubscriptions: 0, countClassification: 'exact', evaluationLimit: 20, inventoryMode: 'shadow', signals: projection.result!.signals },
      dependencyPoolIds: projection.dependencyPoolIds,
      sourceWatermarks: projection.sourceWatermarks,
      evaluationStartedAt: '2027-01-04T00:29:00.000Z',
      calculatedAt: '2027-01-04T00:29:30.000Z',
      observedSeq: projection.invalidationSeq,
      ttl: 0,
    });
    expect(outcome).toBe(PUBLISH_OUTCOME.SUPERSEDED);
    expect((await onlyProjection()).result).toMatchObject({ status: 'available', availableSubscriptions: 4 });
  });

  it('P5-T35 an invalidation that lands during evaluation keeps the projection queued and not fresh', async () => {
    await first([mondays()]);
    const projection = await onlyProjection();
    await availabilityRepository.markDirty(projection, clock.now().toISOString(), clock.now().toISOString(), true);
    clock.advance(1_000);
    const outcome = await availabilityRepository.publish(projection, {
      result: projection.result!,
      dependencyPoolIds: projection.dependencyPoolIds,
      sourceWatermarks: projection.sourceWatermarks,
      evaluationStartedAt: clock.now().toISOString(),
      calculatedAt: clock.now().toISOString(),
      observedSeq: projection.invalidationSeq,
      ttl: 0,
    });
    expect(outcome).toBe(PUBLISH_OUTCOME.PUBLISHED_STILL_DIRTY);
    const stored = await onlyProjection();
    expect(stored.workDueAt).toBeDefined();
    expect(service.isFresh(stored, new Map([[POOL, 0]]), clock.now())).toBe(false);
  });

  it('P5-T36 bursts of invalidations coalesce into one queued recomputation', async () => {
    await first([mondays()]);
    const projection = await onlyProjection();
    await availabilityRepository.markDirty(projection, '2027-01-04T00:30:05.000Z', clock.now().toISOString(), true);
    await availabilityRepository.markDirty(projection, '2027-01-04T00:30:09.000Z', clock.now().toISOString(), true);
    const stored = await onlyProjection();
    expect(stored).toMatchObject({ invalidationSeq: projection.invalidationSeq + 2, workDueAt: '2027-01-04T00:30:05.000Z' });
    clock.advance(10_000);
    expect(await availabilityRepository.listDueWork(clock.now().toISOString(), 10)).toHaveLength(1);
    expect(await drainWork()).toMatchObject({ claimed: 1, published: 1 });
  });

  it('P5-T37 a failed recomputation releases its lease, backs off and succeeds on retry', async () => {
    wire({}, { availabilityMaxOnDemandEvaluations: 0 });
    await availability([mondays()]);
    jest.spyOn(service, 'evaluate').mockRejectedValueOnce(new Error('throttled'));
    expect(await drainWork()).toMatchObject({ claimed: 1, failed: 1 });
    const failed = await onlyProjection();
    expect(failed).toMatchObject({ lastError: 'throttled', attempts: 1, workDueAt: '2027-01-04T00:30:05.000Z' });
    expect(failed.leaseToken).toBeUndefined();
    expect(await drainWork()).toMatchObject({ claimed: 0 });
    clock.advance(6_000);
    expect(await drainWork()).toMatchObject({ claimed: 1, published: 1 });
    expect(await onlyProjection()).toMatchObject({ attempts: 0, result: expect.objectContaining({ availableSubscriptions: 4 }) });
  });

  it('P5-T38 a missed invalidation is detected as drift by refresh-ahead and corrected', async () => {
    await first([mondays()]);
    await exhaustMondays();
    snapshot = index(await store.dump());
    clock.advance(61_000);
    // Watermark unchanged and within the maximum age: the stale answer is still served once, then queued.
    expect((await first([mondays()])).availableSubscriptions).toBe(4);
    expect(await drainWork()).toMatchObject({ published: 1 });
    expect(metrics).toContain(CAPACITY_METRIC.AVAILABILITY_DRIFT);
    expect(await first([mondays()])).toMatchObject({ status: 'soldOut', source: 'projection' });
  });

  it('P5-T39 reconciliation by community or pool republishes drifted projections only', async () => {
    await first([mondays()]);
    await first();
    expect(await service.reconcile({ communityId: 'community-1' })).toEqual({ checked: 2, drifted: 0, republished: 0 });
    await exhaustMondays();
    expect(await service.reconcile({ capacityPoolId: POOL })).toEqual({ checked: 2, drifted: 2, republished: 2 });
    expect((await first([mondays()])).status).toBe('soldOut');
    expect(await rejectionCode(service.reconcile({}))).toBe('VALIDATION_ERROR');
  });

  it('P6-T17 the scheduled sweep recovers a missed stream invalidation without a community or pool hint', async () => {
    await first([mondays()]);
    await first();
    // Inventory sells out but the stream batch is never delivered.
    await exhaustMondays();
    const sweep = await service.reconcileSweep(60_000);
    expect(sweep).toMatchObject({ communities: 1, checked: 2, drifted: 2, republished: 2 });
    expect((await first([mondays()])).status).toBe('soldOut');
    // The next run wraps the registry and finds nothing left to correct.
    const next = await service.reconcileSweep(60_000);
    expect(next).toMatchObject({ drifted: 0, wrapped: true });
  });

  it('P5-T40 a new pool of a fulfilment vendor invalidates the community projections and adds capacity without double counting', async () => {
    expect((await first([mondays()])).availableSubscriptions).toBe(4);
    await ingestAndGenerate(buildSupply({ capacityPoolId: 'pool-2', commitmentId: 'commitment-2', crewIds: ['crew-b'] }));
    await deliver();
    expect(await first([mondays()])).toMatchObject({ availableSubscriptions: 8, countClassification: 'exact' });
  });

  it('P5-T41 another vendor\'s pool does not invalidate projections it cannot serve', async () => {
    await first([mondays()]);
    const before = await onlyProjection();
    await ingestAndGenerate(buildSupply({ vendorId: 'vendor-2', capacityPoolId: 'pool-3', commitmentId: 'commitment-3', crewIds: ['crew-z'] }));
    await deliver();
    expect((await onlyProjection()).invalidationSeq).toBe(before.invalidationSeq);
    expect((await first([mondays()])).availableSubscriptions).toBe(4);
  });

  it('P5-T42 a pending regeneration reports inventoryNotReady until the new revision publishes', async () => {
    await first([mondays()]);
    await intake.ingest({ supply: buildSupply({ commitmentVersion: 2, operationalBufferPercent: 20 }), source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-2' });
    await deliver();
    expect(await first([mondays()])).toMatchObject({ status: 'inventoryNotReady', reasonCode: 'inventoryGenerating', countClassification: 'unknown' });
    expect((await generation.run(POOL, 2, 600_000)).outcome).toBe('ready');
    await deliver();
    expect(await first([mondays()])).toMatchObject({ status: 'available', availableSubscriptions: 4 });
  });

  it('P5-T43 a supply fence reports inventoryNotReady and its release restores availability', async () => {
    await first([mondays()]);
    const { fence } = await fences.acquire({ capacityPoolId: POOL, commitmentId: 'commitment-1', expectedCommitmentVersion: 2, fromDate: '2027-01-04', toDate: '2027-01-04', idempotencyKey: 'fence-1' });
    await deliver();
    expect(await first([mondays()])).toMatchObject({ status: 'inventoryNotReady', reasonCode: 'supplyChangeInProgress' });
    await fences.release({ capacityPoolId: POOL, fenceId: fence.fenceId, outcome: 'aborted' });
    await deliver();
    expect((await first([mondays()])).status).toBe('available');
  });

  it('P5-T44 a subscription that outlasts published inventory is horizonInsufficient', async () => {
    wire({}, { horizonMonths: 4 });
    expect(await first([fullMornings()], { autoRenew: true })).toMatchObject({ status: 'horizonInsufficient', countClassification: 'unknown' });
    // A renewal cycle with fewer preferred days than visits is a package property, reported as notSupported.
    expect(await first([mondays()], { autoRenew: true })).toMatchObject({ status: 'notSupported', reasonCode: 'unsupportedConfiguration' });
  });

  it('P5-T45 a sales-blocked commitment reports salesBlocked, never sold out', async () => {
    await ingestAndGenerate(buildSupply({ commitmentVersion: 2, salesBlocked: true }));
    expect(await first([mondays()])).toMatchObject({ status: 'salesBlocked', reasonCode: BLOCK_REASON.COMMITMENT_SALES_BLOCKED });
  });

  it('P5-T46 capacity consumed outside discovery is reported as an exact sold out', async () => {
    await exhaustMondays();
    expect(await first([mondays()])).toMatchObject({ status: 'soldOut', availableSubscriptions: 0, countClassification: 'exact', reasonCode: 'capacityExhausted' });
  });

  it('P5-T47 start date defaults to today in the visit window timezone and is bounded like checkout', async () => {
    expect((await first([mondays()])).planningStartDate).toBe('2027-01-04');
    clock.set('2027-01-04T20:00:00.000Z');
    expect((await first([mondays()])).planningStartDate).toBe('2027-01-05');
    expect(await first([mondays()], { requestedStartDate: '2027-01-20' })).toMatchObject({ status: 'notSupported', reasonCode: 'startDateNotPermitted' });
    expect(await first([mondays()], { requestedStartDate: '2027-01-01' })).toMatchObject({ status: 'notSupported', reasonCode: 'startDateNotPermitted' });
  });

  it('P5-T48 each planning start date is its own profile and projection', async () => {
    const monday = await first([buildRequirements()], { requestedStartDate: '2027-01-04' });
    const wednesday = await first([buildRequirements()], { requestedStartDate: '2027-01-06' });
    expect(monday.availabilityProfileHash).not.toBe(wednesday.availabilityProfileHash);
    expect(wednesday.planningEndDateExclusive).toBe('2027-02-06');
    expect(await projections()).toHaveLength(2);
  });

  it('P5-T49 auto-renewing subscriptions need every cycle in the horizon, and renewal-reserved capacity is unavailable', async () => {
    const renewing = await first([fullMornings()], { autoRenew: true });
    const single = await first([fullMornings()], { autoRenew: false });
    expect(renewing.availabilityProfileHash).not.toBe(single.availabilityProfileHash);
    expect(renewing).toMatchObject({ planningEndDateExclusive: '2027-03-04', availableSubscriptions: 5, countClassification: 'exact' });
    const held = await checkout(fullMornings(), true);
    await reservations.confirm({ reservationId: held.reservationId, paymentAttemptId: held.paymentAttemptId, confirmationReference: 'order-1', paidBillingCycles: [1], idempotencyKey: 'confirm-1' });
    await deliver();
    expect(await first([fullMornings()], { autoRenew: true })).toMatchObject({ availableSubscriptions: 4, countClassification: 'exact' });
  });

  it('P5-T50 TTL only cleans up projections; freshness and inventory never depend on it', async () => {
    await first([mondays()]);
    const [projection] = await projections();
    expect(projection.ttl).toBe(Math.floor(Date.parse('2027-01-04T00:30:00.000Z') / 1000) + 14 * 86_400);
    const stored = await onlyProjection();
    expect(service.isFresh(stored, new Map([[POOL, 0]]), clock.now())).toBe(true);
    expect(nonProjection(await store.dump()).filter((item) => 'ttl' in item)).toEqual([]);
  });

  it('P5-T51 responses carry no vendor, pool, crew, commitment or bucket identity', async () => {
    const response = await service.getPackageAvailability(request([mondays(), buildRequirements()]));
    const text = JSON.stringify(response);
    for (const secret of ['vendor-1', POOL, 'crew-a', 'commitment-1', '0900-1300', 'heldMinutes', 'dependencyPoolIds', 'signals']) {
      expect(text).not.toContain(secret);
    }
  });

  it('P5-T52 shadow inventory is never bookable', async () => {
    const results = await availability([mondays(), buildRequirements()]);
    expect(results.every((result) => result.bookable === false && result.inventoryMode === 'shadow')).toBe(true);
  });

  it('P6-T18 bookable follows the community activation registry: v2 sells available windows, closed and legacy never do', async () => {
    const registry = new CapacityActivationRepository();
    const register = async (salesEngine: 'legacy' | 'v2' | 'closed', version: number | null) =>
      registry.transact([
        registry.scopePutAction({ scopeId: 'scope-1', state: 'authoritative', salesEngine, version: (version ?? 0) + 1 } as never, version),
        ...(version === null ? [registry.communityPointerAction('community-1', 'scope-1')] : []),
      ]);
    const unregistered = await service.getPackageAvailability(request([mondays()]));
    expect(unregistered.salesEngine).toBe('legacy');
    expect(unregistered.results[0]).toMatchObject({ bookable: false, inventoryMode: 'shadow' });

    await register('v2', null);
    const selling = await service.getPackageAvailability(request([mondays(), buildRequirements()]));
    expect(selling.salesEngine).toBe('v2');
    expect(selling.results.map((row) => [row.status, row.bookable, row.inventoryMode])).toEqual([
      ['available', true, 'authoritative'],
      ['available', true, 'authoritative'],
    ]);

    await exhaustMondays();
    await deliver();
    const soldOut = await first([mondays()]);
    expect([soldOut.status, soldOut.bookable]).toEqual(['soldOut', false]);

    await register('closed', 1);
    const closed = await service.getPackageAvailability(request([buildRequirements()]));
    expect(closed.salesEngine).toBe('closed');
    expect(closed.results[0].bookable).toBe(false);
  });

  it('P6-T19 an unreadable registry grants no sale permission and does not fail discovery', async () => {
    const failing = Object.assign(Object.create(PackageAvailabilityRepository.prototype), availabilityRepository, {
      getCommunitySalesEngine: async () => { throw new Error('throttled'); },
    }) as PackageAvailabilityRepository;
    const degraded = new PackageAvailabilityService(failing, config, clock, timer, sequentialIds('lease-x'));
    const response = await degraded.getPackageAvailability(request([buildRequirements()]));
    expect(response.salesEngine).toBe('closed');
    expect(response.results[0]).toMatchObject({ status: 'available', bookable: false });
  });

  it('P5-T53 a checkout rejection for a profile discovery advertised is measured and invalidates the projection', async () => {
    expect((await first([mondays()])).status).toBe('available');
    const before = await onlyProjection();
    await exhaustMondays();
    expect(await rejectionCode(checkout(mondays()))).toBe('CAPACITY_UNAVAILABLE');
    expect(metrics).toContain(CAPACITY_METRIC.AVAILABILITY_CHECKOUT_MISMATCH);
    const after = await onlyProjection();
    expect(after.invalidationSeq).toBe(before.invalidationSeq + 1);
    expect((await first([mondays()])).status).toBe('soldOut');
  });

  it('P5-T54 the vendor view is scoped to the vendor and withholds counts of shared profiles', async () => {
    await first([mondays()]);
    await first([mondays({ sales: { ...mondays().sales, fulfilmentVendorIds: ['vendor-1', 'vendor-2'] } })]);
    await checkout(mondays());
    const view = await service.getVendorPackageAvailability({ vendorId: 'vendor-1', fromDate: '2027-01-04', toDate: '2027-01-31' });
    expect(view.pools).toHaveLength(1);
    // Four of the five Monday visits fall inside the requested January range.
    expect(view.pools[0].totals).toMatchObject({ heldMinutes: 180, soldMinutes: 0 });
    const shared = view.pools[0].profiles.find((profile) => profile.sharedWithOtherVendors)!;
    const exclusive = view.pools[0].profiles.find((profile) => !profile.sharedWithOtherVendors)!;
    expect(shared).not.toHaveProperty('availableSubscriptions');
    expect(exclusive.availableSubscriptions).toBe(4);
    expect(await rejectionCode(service.getVendorPackageAvailability({ vendorId: 'vendor-2', capacityPoolId: POOL }))).toBe('UNAUTHORIZED_CALLER');
    expect((await service.getVendorPackageAvailability({ vendorId: 'vendor-2' })).pools).toEqual([]);
    expect(await rejectionCode(service.getVendorPackageAvailability({ vendorId: 'vendor-1', fromDate: '2027-01-04', toDate: '2027-12-31' }))).toBe('VALIDATION_ERROR');
  });

  it('P5-T58 unprocessed BatchGet keys are retried; a persistent failure degrades to unknown', async () => {
    class FlakyRepository extends PackageAvailabilityRepository {
      failures = 1;
      protected override async sendBatchGet(table: string, keys: Array<{ PK: string; SK: string }>): Promise<BatchGetCommandOutput> {
        if (this.failures > 0) {
          this.failures -= 1;
          return { Responses: { [table]: [] }, UnprocessedKeys: { [table]: { Keys: keys } }, $metadata: {} };
        }
        return super.sendBatchGet(table, keys);
      }
    }
    const flaky = new FlakyRepository();
    service = new PackageAvailabilityService(flaky, config, clock, timer, sequentialIds('lease'));
    await first([mondays()]);
    flaky.failures = 1;
    expect((await first([mondays()])).source).toBe('projection');
    flaky.failures = 100;
    expect(await first([mondays()])).toMatchObject({ status: 'unknown', reasonCode: 'dependencyUnavailable', source: 'none' });
  });

  it('P5-T59 configuration stays fail-closed', () => {
    expect(() => loadCapacityInventoryConfig({ CAPACITY_INVENTORY_MODE: 'authoritative' })).toThrow(/not permitted/);
    expect(() => loadCapacityInventoryConfig({ AVAILABILITY_EVALUATION_LIMIT: '0' })).toThrow(/expected 1\.\.100/);
    expect(() => loadCapacityInventoryConfig({ AVAILABILITY_MAX_ON_DEMAND_EVALUATIONS: '26' })).toThrow();
    expect(loadCapacityInventoryConfig({})).toMatchObject({ availabilityEvaluationLimit: 20, availabilityTargetFreshnessSeconds: 60, availabilityMaxAgeSeconds: 120, availabilityMaxOnDemandEvaluations: 3 });
  });

  it('P5-T60 discovery works while reservations are disabled and still writes no inventory', async () => {
    wire({ reservationMode: 'disabled' });
    const before = nonProjection(await store.dump());
    expect(await first([mondays()])).toMatchObject({ status: 'available', availableSubscriptions: 4, bookable: false });
    expect(nonProjection(await store.dump()).map(stable).sort()).toEqual(before.map(stable).sort());
  });
});
