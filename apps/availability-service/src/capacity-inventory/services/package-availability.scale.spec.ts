/* eslint-disable mvrx/no-direct-dynamodb -- test-only: simulates throttled and partial BatchGet responses */
import '../testing/capacity-test-env.test-helper';

import type { BatchGetCommandInput, BatchGetCommandOutput } from '@aws-sdk/lib-dynamodb';

import type { CapacityInventoryConfig } from '../config';
import { SNAPSHOT_SOURCE } from '../domain/constants';
import { PackageAvailabilityRepository, type PackageAvailabilityProjection } from '../repositories/package-availability.repository';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { buildRequirements, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { CapacityGenerationService } from './capacity-generation.service';
import { CommitmentIntakeService, INTAKE_OUTCOME } from './commitment-intake.service';
import { PackageAvailabilityService } from './package-availability.service';

jest.setTimeout(300_000);

const store = createCapacityTestStore();
const PROJECTIONS = 2_050;

let clock: FakeClock;
let config: CapacityInventoryConfig;

/** Returns part of every BatchGet as UnprocessedKeys, like a throttled table. */
class ThrottledRepository extends CapacityReservationRepository {
  calls = 0;
  constructor(private readonly dropFirstCalls: number) {
    super();
  }

  protected override async sendBatchGetRequest(requestItems: BatchGetCommandInput['RequestItems']): Promise<BatchGetCommandOutput> {
    this.calls += 1;
    if (this.calls > this.dropFirstCalls) return super.sendBatchGetRequest(requestItems);
    const [table, request] = Object.entries(requestItems ?? {})[0];
    const keys = request.Keys ?? [];
    const served = keys.slice(0, Math.floor(keys.length / 2));
    const result = served.length > 0 ? await super.sendBatchGetRequest({ [table]: { ...request, Keys: served } }) : { Responses: { [table]: [] } };
    return { ...result, UnprocessedKeys: { [table]: { ...request, Keys: keys.slice(served.length) } } } as BatchGetCommandOutput;
  }
}

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7 });
  const repository = new CapacityReservationRepository();
  const generation = new CapacityGenerationService(repository, config, clock);
  const intake = new CommitmentIntakeService(repository, generation, config, clock);
  for (const supply of [buildSupply(), buildSupply({ capacityPoolId: 'pool-2', commitmentId: 'commitment-2', crewIds: ['crew-b'] })]) {
    const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: `evt-${supply.commitmentId}`, correlationId: 'corr' });
    expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
    expect((await generation.run(supply.capacityPoolId, result.revision as number, 600_000)).outcome).toBe('ready');
  }
});

afterAll(async () => {
  await store.teardown();
});

describe('Phase 6 projection hardening at scale', () => {
  it('P6-T15 BatchGet retries unprocessed keys and never returns a partial result', async () => {
    const throttled = new ThrottledRepository(3);
    const pools = await throttled.batchGetPools(['pool-1', 'pool-2']);
    expect(pools.map((pool) => pool.capacityPoolId)).toEqual(['pool-1', 'pool-2']);
    expect(throttled.calls).toBeGreaterThan(1);

    const starved = new ThrottledRepository(Number.POSITIVE_INFINITY);
    await expect(starved.batchGetPools(['pool-1', 'pool-2'])).rejects.toMatchObject({ name: 'BatchGetIncompleteError' });
  });

  it('P6-T16 invalidation reaches every projection beyond 2,000 through a durable, resumable fan-out', async () => {
    const repository = new PackageAvailabilityRepository();
    const now = clock.now().toISOString();
    const requirements = buildRequirements() as unknown as PackageAvailabilityProjection['requirements'];
    const ttl = Math.floor(clock.now().getTime() / 1000) + 86_400;
    for (let index = 0; index < PROJECTIONS; index += 1) {
      const projection: PackageAvailabilityProjection = {
        communityId: 'community-1',
        packageId: `package-${String(index).padStart(5, '0')}`,
        packageRevision: 1,
        visitWindowId: 'morning',
        profileHash: `hash-${index}`,
        planningStartDate: '2027-01-11',
        autoRenew: false,
        horizonMonths: 2,
        allocationPolicyVersion: 1,
        vendorScope: index % 2 === 0 ? ['vendor-1'] : [],
        requirements,
        dependencyPoolIds: ['pool-1'],
        sourceWatermarks: {},
        projectionVersion: 1,
        invalidationSeq: 0,
        publishedInvalidationSeq: 0,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      };
      await repository.registerProjection(projection, '2099-01-01T00:00:00.000Z', ttl);
    }

    let tick = 0;
    // Each timer read advances 5 ms, so a zero inline budget stops after the first page.
    const timer = { now: () => (tick += 5) };
    const service = new PackageAvailabilityService(repository, config, clock, timer, sequentialIds('lease'));
    const inline = await service.invalidatePools([{ capacityPoolId: 'pool-1', communityIds: ['community-1'], vendorIds: ['vendor-1'] }], 0);
    expect(inline.deferred).toBe(1);
    expect(inline.invalidated).toBeLessThan(PROJECTIONS);

    let completed = 0;
    for (let run = 0; run < 20 && completed === 0; run += 1) completed += await service.processFanOutWork(1_000_000);
    expect(completed).toBe(1);
    expect(await repository.listDueFanOutTasks('2999-01-01T00:00:00.000Z', 10)).toHaveLength(0);

    const all: PackageAvailabilityProjection[] = [];
    let cursor: string | undefined;
    do {
      const page = await repository.listCommunityProjectionsPage('community-1', '2027-01-01', 500, cursor);
      all.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    expect(all).toHaveLength(PROJECTIONS);
    expect(all.filter((projection) => projection.invalidationSeq !== 1)).toEqual([]);
  });
});
