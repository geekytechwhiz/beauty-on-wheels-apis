import '../testing/capacity-test-env.test-helper';

import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import type { CapacityInventoryConfig } from '../config';
import {
  BUCKET_STATUS,
  CONFLICT_KIND,
  DATE_CAPACITY_STATE,
  GENERATION_STATUS,
  INVENTORY_MODE,
  SNAPSHOT_SOURCE,
  SUPPLY_ASSESSMENT_OUTCOME,
} from '../domain/constants';
import { CapacityInventoryRepository } from '../repositories/capacity-inventory.repository';
import type { VendorSupplyClient, VendorSupplyEntry } from '../integrations/vendor-supply.client';
import { CapacityGenerationService } from './capacity-generation.service';
import { CAPACITY_METRIC, setCapacityMetricSink, type CapacityMetricName } from './capacity-metrics';
import { CapacityQueryService, ShadowInventoryNotSellableError } from './capacity-query.service';
import { CapacityReconciliationService } from './capacity-reconciliation.service';
import { CapacityWorkersService } from './capacity-workers.service';
import { CommitmentIntakeService, INTAKE_OUTCOME } from './commitment-intake.service';
import { SupplyImpactService } from './supply-impact.service';

jest.setTimeout(60_000);

const store = createCapacityTestStore();
const POOL = 'pool-1';

let clock: FakeClock;
let config: CapacityInventoryConfig;
let repository: CapacityInventoryRepository;
let generation: CapacityGenerationService;
let intake: CommitmentIntakeService;
let query: CapacityQueryService;
let metrics: CapacityMetricName[];

function wire(overrides: Partial<CapacityInventoryConfig> = {}) {
  config = testConfig(overrides);
  repository = new CapacityInventoryRepository();
  generation = new CapacityGenerationService(repository, config, clock);
  intake = new CommitmentIntakeService(repository, generation, config, clock);
  query = new CapacityQueryService(repository, config);
}

beforeEach(async () => {
  await store.reset();
  // 06:00 on Monday 2027-01-04 in Asia/Kolkata.
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  metrics = [];
  setCapacityMetricSink({ record: (name) => metrics.push(name) });
  wire();
});

afterAll(async () => {
  setCapacityMetricSink(undefined);
  await store.teardown();
});

async function ingest(supply: VendorCommitmentSupply, eventId = `evt-${supply.commitmentId}-${supply.commitmentVersion}`) {
  return intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId, correlationId: `corr-${eventId}` });
}

async function ingestAndGenerate(supply: VendorCommitmentSupply) {
  const result = await ingest(supply);
  expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
  const run = await generation.run(supply.capacityPoolId, result.revision as number, 600_000);
  expect(run.outcome).toBe('ready');
  return { result, run };
}

async function bucketsOn(date: string) {
  return (await repository.listBuckets(POOL, date.slice(0, 7), date, date)).sort((a, b) =>
    a.blockId < b.blockId ? -1 : 1,
  );
}

async function addDemand(date: string, blockId: string, demand: { heldMinutes?: number; soldMinutes?: number }) {
  const bucket = (await bucketsOn(date)).find((item) => item.blockId === blockId);
  if (!bucket) throw new Error(`bucket ${date} ${blockId} missing`);
  await repository.transact([
    {
      Put: {
        TableName: process.env.DYNAMODB_TABLE_NAME as string,
        Item: repository.bucketItem({ ...bucket, ...demand, version: bucket.version + 1 }),
      },
    },
  ]);
}

describe(`capacity inventory flow (${store.mode})`, () => {
  it('P2-T32 activation creates a pool, generates the horizon and publishes a ready shadow revision', async () => {
    await ingestAndGenerate(buildSupply());

    const status = await query.getGenerationStatus({ capacityPoolId: POOL });
    expect(status.pool).toMatchObject({
      generationStatus: 'ready',
      consistent: true,
      sellable: false,
      inventoryMode: INVENTORY_MODE.SHADOW,
      activeInventoryRevision: 1,
      coverageFrom: '2027-01-04',
      coverageThrough: '2027-02-03',
      obligationCoverage: 'notReconciled',
    });
    expect(status.jobs[0]).toMatchObject({ status: GENERATION_STATUS.READY, revision: 1 });
    expect(status.jobs[0]).not.toHaveProperty('leaseToken');
    expect(status.completedMonths).toEqual(['2027-01', '2027-02']);

    const inventory = await query.getPoolInventory({ capacityPoolId: POOL, fromDate: '2027-01-04', toDate: '2027-02-05' });
    const monday = inventory.dates.find((date) => date.date === '2027-01-04');
    expect(monday?.state).toBe(DATE_CAPACITY_STATE.SUPPLIED);
    expect(monday?.totals).toMatchObject({ productiveMinutes: 420, sellableMinutes: 378, bufferMinutes: 42, availableMinutes: 378 });
    expect(inventory.dates.find((date) => date.date === '2027-01-09')?.state).toBe(DATE_CAPACITY_STATE.ZERO_SUPPLY);
    expect(inventory.dates.find((date) => date.date === '2027-02-04')?.state).toBe(DATE_CAPACITY_STATE.NOT_GENERATED);

    const pools = await query.listCommunityPools({ communityId: 'community-1' });
    expect(pools.items.map((pool) => pool.capacityPoolId)).toEqual([POOL]);
    const state = await repository.getCommitmentState('commitment-1');
    expect(state).toMatchObject({ desiredVersion: 1, appliedVersion: 1 });
    expect(metrics).toEqual(expect.arrayContaining([CAPACITY_METRIC.EVENT_RECEIVED, CAPACITY_METRIC.GENERATION_COMPLETED]));
  });

  it('P2-T33 redelivery of the same version is acknowledged as a duplicate without a new revision', async () => {
    await ingestAndGenerate(buildSupply());
    const again = await ingest(buildSupply(), 'evt-redelivered');
    expect(again.outcome).toBe(INTAKE_OUTCOME.DUPLICATE);
    expect((await repository.getPool(POOL))?.desiredInventoryRevision).toBe(1);
    expect(metrics).toContain(CAPACITY_METRIC.EVENT_DUPLICATE);
  });

  it('P2-T34 the same version with different content is an integrity conflict and changes nothing', async () => {
    await ingestAndGenerate(buildSupply());
    const tampered = await ingest(buildSupply({ operationalBufferPercent: 0 }), 'evt-tampered');
    expect(tampered.outcome).toBe(INTAKE_OUTCOME.INTEGRITY_CONFLICT);
    const conflicts = await query.getConflicts({ capacityPoolId: POOL });
    expect(conflicts.items.map((conflict) => conflict.kind)).toContain(CONFLICT_KIND.SUPPLY_INTEGRITY);
    expect((await bucketsOn('2027-01-04')).reduce((sum, bucket) => sum + bucket.sellableMinutes, 0)).toBe(378);
    expect(metrics).toContain(CAPACITY_METRIC.SUPPLY_INTEGRITY_CONFLICT);
  });

  it('P2-T35 an older version arriving after a newer one is stale', async () => {
    await ingestAndGenerate(buildSupply({ commitmentVersion: 3, operationalBufferPercent: 20 }));
    const late = await ingest(buildSupply({ commitmentVersion: 2 }));
    expect(late.outcome).toBe(INTAKE_OUTCOME.STALE);
    expect((await bucketsOn('2027-01-04')).reduce((sum, bucket) => sum + bucket.sellableMinutes, 0)).toBe(336);
    expect(metrics).toContain(CAPACITY_METRIC.EVENT_STALE);
  });

  it('P2-T36 a reduction below recorded demand keeps balances, marks deficits and opens conflicts', async () => {
    await ingestAndGenerate(buildSupply());
    await addDemand('2027-01-04', '0900-1300', { soldMinutes: 200, heldMinutes: 10 });

    await ingestAndGenerate(
      buildSupply({ commitmentVersion: 2, workingIntervals: [{ startTime: '09:00', endTime: '11:00' }], breakIntervals: [] }),
    );

    const buckets = await bucketsOn('2027-01-04');
    const retired = buckets.find((bucket) => bucket.blockId === '0900-1300');
    expect(retired).toMatchObject({ soldMinutes: 200, heldMinutes: 10, sellableMinutes: 0, deficitMinutes: 210, retired: true });
    const replacement = buckets.find((bucket) => bucket.blockId === '0900-1100');
    expect(replacement?.status).toBe(BUCKET_STATUS.SALES_BLOCKED);
    expect(replacement?.blockReasons).toContain('pendingAllocationMigration');
    const afternoon = buckets.find((bucket) => bucket.blockId === '1400-1700');
    expect(afternoon).toMatchObject({ status: BUCKET_STATUS.CLOSED, sellableMinutes: 0 });

    const conflicts = await query.getConflicts({ capacityPoolId: POOL });
    expect(conflicts.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: CONFLICT_KIND.OVERCOMMITTED, date: '2027-01-04', blockId: '0900-1300' })]),
    );
    const utilization = await query.getVendorUtilization({ vendorId: 'vendor-1', fromDate: '2027-01-04', toDate: '2027-01-04' });
    expect(utilization.pools[0].overcommittedBuckets).toBe(1);
    expect(utilization.totals.deficitMinutes).toBe(210);
    expect(metrics).toContain(CAPACITY_METRIC.OVERCOMMITTED_BUCKETS);

    const adjustments = (await store.dump()).filter((item) => item.entityType === 'CapacityAdjustment' && item.date === '2027-01-04');
    expect(adjustments.map((item) => item.kind)).toEqual(expect.arrayContaining(['created', 'retired']));
  });

  it('P2-T37 cancellation withdraws future supply, keeps history and cannot be reopened', async () => {
    await ingestAndGenerate(buildSupply());
    await addDemand('2027-01-05', '1400-1700', { soldMinutes: 30 });
    await ingestAndGenerate(buildSupply({ commitmentVersion: 2, status: 'CANCELLED', salesBlocked: true }));

    const buckets = await bucketsOn('2027-01-05');
    expect(buckets.every((bucket) => bucket.status === BUCKET_STATUS.CANCELLED && bucket.sellableMinutes === 0)).toBe(true);
    expect(buckets.find((bucket) => bucket.blockId === '1400-1700')).toMatchObject({ soldMinutes: 30, deficitMinutes: 30 });

    const reopen = await ingest(buildSupply({ commitmentVersion: 3 }));
    expect(reopen.outcome).toBe(INTAKE_OUTCOME.STALE);
    expect((await repository.getCommitmentState('commitment-1'))?.cancelledAtVersion).toBe(2);
  });

  it('P2-T38 salesBlocked supply is generated but not available for sale', async () => {
    await ingestAndGenerate(buildSupply({ salesBlocked: true }));
    const buckets = await bucketsOn('2027-01-04');
    expect(buckets.every((bucket) => bucket.status === BUCKET_STATUS.SALES_BLOCKED && bucket.availableMinutes === 0)).toBe(true);
    expect(buckets.reduce((sum, bucket) => sum + bucket.sellableMinutes, 0)).toBe(378);
  });

  it('P2-T39 generation resumes from month checkpoints after a failure without rewriting finished months', async () => {
    const result = await ingest(buildSupply());
    const original = repository.transact.bind(repository);
    let failOnce = true;
    const spy = jest.spyOn(repository, 'transact').mockImplementation(async (actions) => {
      const writesFebruary = actions.some((action) => String(action.Put?.Item?.PK ?? '').includes('#MONTH#2027-02'));
      if (failOnce && writesFebruary) {
        failOnce = false;
        throw new Error('simulated throttling');
      }
      return original(actions);
    });

    const first = await generation.run(POOL, result.revision as number, 600_000);
    expect(first.outcome).toBe('failedRetryable');
    const failedJob = await repository.getJob(POOL, result.revision as number);
    expect(failedJob).toMatchObject({ status: GENERATION_STATUS.FAILED_RETRYABLE, attempts: 1 });
    expect(failedJob).not.toHaveProperty('leaseToken');
    expect((await repository.listChunks(POOL, 1)).map((chunk) => chunk.month)).toEqual(['2027-01']);

    spy.mockClear();
    clock.advance(60_000);
    const second = await generation.run(POOL, result.revision as number, 600_000);
    expect(second.outcome).toBe('ready');
    const rewroteJanuary = spy.mock.calls.some(([actions]) =>
      actions.some((action) => String(action.Put?.Item?.PK ?? '').includes('#MONTH#2027-01')),
    );
    expect(rewroteJanuary).toBe(false);
    spy.mockRestore();
  });

  it('P2-T40 a time budget yields and a later run completes the same revision', async () => {
    const result = await ingest(buildSupply());
    expect((await generation.run(POOL, result.revision as number, 0)).outcome).toBe('yielded');
    expect((await repository.getJob(POOL, 1))?.status).toBe(GENERATION_STATUS.GENERATING);
    expect((await repository.getPool(POOL))?.activeInventoryRevision).toBe(0);
    expect((await generation.run(POOL, result.revision as number, 600_000)).outcome).toBe('ready');
  });

  it('P2-T41 an older revision is superseded and never published over a newer one', async () => {
    const v1 = await ingest(buildSupply());
    const v2 = await ingest(buildSupply({ commitmentVersion: 2, operationalBufferPercent: 50 }));
    expect((await generation.run(POOL, v1.revision as number, 600_000)).outcome).toBe('superseded');
    expect((await repository.getJob(POOL, v1.revision as number))?.status).toBe(GENERATION_STATUS.SUPERSEDED);
    expect((await generation.run(POOL, v2.revision as number, 600_000)).outcome).toBe('ready');
    expect((await bucketsOn('2027-01-04')).reduce((sum, bucket) => sum + bucket.sellableMinutes, 0)).toBe(210);
  });

  it('P2-T42 a revision requested mid-generation fences the running job out', async () => {
    const v1 = await ingest(buildSupply());
    const original = repository.listBuckets.bind(repository);
    let injected = false;
    jest.spyOn(repository, 'listBuckets').mockImplementation(async (poolId, month, from, to) => {
      if (!injected && month === '2027-02') {
        injected = true;
        await ingest(buildSupply({ commitmentVersion: 2, operationalBufferPercent: 50 }));
      }
      return original(poolId, month, from, to);
    });
    expect((await generation.run(POOL, v1.revision as number, 600_000)).outcome).toBe('superseded');
    const pool = await repository.getPool(POOL);
    expect(pool).toMatchObject({ activeInventoryRevision: 0, desiredInventoryRevision: 2 });
    jest.restoreAllMocks();
    expect((await generation.run(POOL, 2, 600_000)).outcome).toBe('ready');
  });

  it('P2-T43 concurrent runners cannot both hold the lease', async () => {
    const v1 = await ingest(buildSupply());
    const other = new CapacityGenerationService(repository, config, clock);
    const outcomes = (await Promise.all([
      generation.run(POOL, v1.revision as number, 600_000),
      other.run(POOL, v1.revision as number, 600_000),
    ])).map((run) => run.outcome);
    expect(outcomes).toContain('ready');
    expect(outcomes.filter((outcome) => outcome === 'ready')).toHaveLength(1);
    expect(outcomes.every((outcome) => outcome === 'ready' || outcome === 'leaseUnavailable' || outcome === 'alreadyTerminal')).toBe(true);
  });

  it('P2-T44 the horizon rolls forward daily through the scheduled workers', async () => {
    await ingestAndGenerate(buildSupply());
    const workers = new CapacityWorkersService(repository, generation, config, clock);
    expect(await workers.extendHorizons()).toEqual([]);

    clock.set('2027-01-04T18:31:00.000Z'); // 00:01 on 2027-01-05 in Asia/Kolkata
    expect(await workers.extendHorizons()).toEqual([POOL]);
    const results = await workers.runDueGenerations(() => 600_000);
    expect(results.map((run) => run.outcome)).toEqual(['ready']);
    const pool = await repository.getPool(POOL);
    expect(pool).toMatchObject({ coverageFrom: '2027-01-05', coverageThrough: '2027-02-04', activeInventoryRevision: 2 });
  });

  it('P2-T45 several commitments feed one pool without double counting a crew', async () => {
    await ingestAndGenerate(buildSupply({ commitmentId: 'commitment-a' }));
    await ingestAndGenerate(
      buildSupply({
        commitmentId: 'commitment-b',
        effectiveFrom: '2027-01-02',
        workingIntervals: [{ startTime: '16:00', endTime: '20:00' }],
        breakIntervals: [],
      }),
    );
    const buckets = (await bucketsOn('2027-01-04')).filter((bucket) => !bucket.retired);
    expect(buckets.map((bucket) => `${bucket.commitmentId}:${bucket.blockId}`).sort()).toEqual([
      'commitment-a:0900-1300',
      'commitment-a:1400-1700',
      'commitment-b:1700-2000',
    ]);
    expect((await repository.listContributors(POOL)).map((item) => item.appliedVersion)).toEqual([1, 1]);
    const conflicts = await query.getConflicts({ capacityPoolId: POOL });
    expect(conflicts.items.map((item) => item.kind)).toContain(CONFLICT_KIND.DUPLICATE_CREW_CONTRIBUTION);
  });

  it('P2-T46 legacy mode records supply without generating inventory', async () => {
    wire({ inventoryMode: INVENTORY_MODE.LEGACY });
    const result = await ingest(buildSupply());
    expect(result.outcome).toBe(INTAKE_OUTCOME.RECORDED);
    expect(result.revision).toBeUndefined();
    expect(await repository.listRecentJobs(POOL, 5)).toEqual([]);
    expect(await repository.getSnapshot('commitment-1', 1)).not.toBeNull();
  });

  it('P2-T47 shadow inventory refuses sale-time reads and counts the attempt', async () => {
    await ingestAndGenerate(buildSupply());
    await expect(
      query.getPoolInventory({ capacityPoolId: POOL, fromDate: '2027-01-04', toDate: '2027-01-04', purpose: 'sale' }),
    ).rejects.toBeInstanceOf(ShadowInventoryNotSellableError);
    expect(metrics).toContain(CAPACITY_METRIC.SHADOW_SALES_ATTEMPT);
  });

  it('P2-T48 supply-change assessment is advisory and indeterminate while obligations are unreconciled', async () => {
    const impact = new SupplyImpactService(repository, config, clock);
    const v1 = await ingest(buildSupply());
    const notReady = await impact.assess({ proposedSupply: buildSupply({ commitmentVersion: 2, operationalBufferPercent: 30 }) });
    expect(notReady.outcome).toBe(SUPPLY_ASSESSMENT_OUTCOME.NOT_READY);
    await generation.run(POOL, v1.revision as number, 600_000);

    const reduced = await impact.assess({ proposedSupply: buildSupply({ commitmentVersion: 2, operationalBufferPercent: 30 }) });
    expect(reduced).toMatchObject({ outcome: SUPPLY_ASSESSMENT_OUTCOME.INDETERMINATE, advisoryOnly: true });
    const grown = await impact.assess({ proposedSupply: buildSupply({ commitmentVersion: 2, operationalBufferPercent: 0 }) });
    expect(grown.outcome).toBe(SUPPLY_ASSESSMENT_OUTCOME.NO_REDUCTION);
  });

  it('P2-T49 reconciliation ingests versions missed on the event channel and reports drift', async () => {
    await ingestAndGenerate(buildSupply());
    const entries: VendorSupplyEntry[] = [
      { commitmentId: 'commitment-1', schemaVersion: 2, supply: buildSupply({ commitmentVersion: 2, operationalBufferPercent: 50 }) },
    ];
    const vendor: VendorSupplyClient = { read: jest.fn(async () => entries) };
    const reconciliation = new CapacityReconciliationService(repository, vendor, generation, intake, config, clock);
    const report = await reconciliation.reconcilePool({ capacityPoolId: POOL, correlationId: 'corr-recon' });
    expect(vendor.read).toHaveBeenCalledWith({ capacityPoolId: POOL }, 'corr-recon');
    expect(report.ingested).toEqual([{ commitmentId: 'commitment-1', commitmentVersion: 2, outcome: INTAKE_OUTCOME.APPLIED }]);
    expect(report.versionLag).toBe(1);
    expect(metrics).toEqual(expect.arrayContaining([CAPACITY_METRIC.DRIFT, CAPACITY_METRIC.VERSION_LAG]));
    const snapshot = await repository.getSnapshot('commitment-1', 2);
    expect(snapshot?.source).toBe(SNAPSHOT_SOURCE.VENDOR_API);

    entries.length = 0;
    const missing = await reconciliation.reconcilePool({ capacityPoolId: POOL });
    expect(missing.missingAtVendor).toEqual(['commitment-1']);
  });

  it('P2-T50 a read-back validation failure fails permanently without publishing', async () => {
    const v1 = await ingest(buildSupply());
    const original = repository.listBuckets.bind(repository);
    let calls = 0;
    jest.spyOn(repository, 'listBuckets').mockImplementation(async (...args) => {
      calls += 1;
      const buckets = await original(...args);
      // The first two calls are generation reads; later ones are validation reads.
      return calls > 2 ? buckets.map((bucket) => ({ ...bucket, sellableMinutes: bucket.sellableMinutes + 1 })) : buckets;
    });
    expect((await generation.run(POOL, v1.revision as number, 600_000)).outcome).toBe('failedPermanent');
    jest.restoreAllMocks();
    const pool = await repository.getPool(POOL);
    expect(pool).toMatchObject({ activeInventoryRevision: 0, generationStatus: GENERATION_STATUS.FAILED_PERMANENT });
    expect((await repository.getJob(POOL, 1))?.validationIssues?.length).toBeGreaterThan(0);
    const conflicts = await query.getConflicts({});
    expect(conflicts.items.map((item) => item.kind)).toContain(CONFLICT_KIND.GENERATION_FAILED);
    expect((await query.getGenerationStatus({ capacityPoolId: POOL })).pool.generationStatus).toBe('failed');
  });
});
