import '../testing/capacity-test-env.test-helper';

import { SNAPSHOT_SOURCE } from '../domain/constants';
import {
  CAPACITY_READINESS_REASON,
  CAPACITY_READINESS_STATUS,
  emptyReadinessTotals,
  evaluatePoolReadiness,
  overallReadiness,
} from '../domain/capacity-readiness';
import { getVendorCapacityReadiness } from '../handlers/capacity-internal';
import { CapacityInventoryRepository } from '../repositories/capacity-inventory.repository';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { CapacityGenerationService } from './capacity-generation.service';
import { CapacityQueryService } from './capacity-query.service';
import { CommitmentIntakeService, INTAKE_OUTCOME } from './commitment-intake.service';

jest.setTimeout(120_000);

const store = createCapacityTestStore();
let query: CapacityQueryService;
let clock: FakeClock;

async function seedPool(): Promise<void> {
  const config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7 });
  const repository = new CapacityReservationRepository();
  const generation = new CapacityGenerationService(repository, config, clock);
  const intake = new CommitmentIntakeService(repository, generation, config, clock);
  const result = await intake.ingest({ supply: buildSupply({ crewIds: ['crew-a'] }), source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-1', correlationId: 'corr' });
  expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
  expect((await generation.run('pool-1', result.revision as number, 600_000)).outcome).toBe('ready');
}

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  query = new CapacityQueryService(new CapacityInventoryRepository(), testConfig({ horizonMonths: 2 }), () => clock.now());
});

afterAll(async () => {
  await store.teardown();
});

describe('Phase 8.4 G-06 commitment inventory readiness', () => {
  it('P84-R01 reports notConfigured for a vendor without pools instead of zero capacity', async () => {
    const result = await query.getVendorReadiness({ vendorId: 'vendor-1' });
    expect(result).toEqual({
      vendorId: 'vendor-1',
      status: CAPACITY_READINESS_STATUS.NOT_CONFIGURED,
      reasonCodes: [CAPACITY_READINESS_REASON.NO_POOLS],
      pools: [],
      truncated: false,
    });
  });

  it('P84-R02 reports a generated pool with crew-minute totals over the next 7 days', async () => {
    await seedPool();
    const result = await query.getVendorReadiness({ vendorId: 'vendor-1' });
    expect(result.pools).toHaveLength(1);
    const [pool] = result.pools;
    expect(pool.range).toEqual({ fromDate: '2027-01-04', toDate: '2027-01-10' });
    expect(pool.generationStatus).toBe('ready');
    expect(pool.readiness.totals.sellableMinutes).toBeGreaterThan(0);
    expect(pool.readiness.totals.soldMinutes).toBe(0);
    expect(pool.readiness.reasonCodes).not.toContain(CAPACITY_READINESS_REASON.COVERAGE_GAP);
    expect(pool.readiness.reasonCodes).not.toContain(CAPACITY_READINESS_REASON.NO_SELLABLE_SUPPLY);
    // Legacy obligations are not reconciled into minutes, so zero sold is flagged, not trusted.
    expect(pool.readiness.reasonCodes).toContain(CAPACITY_READINESS_REASON.OBLIGATIONS_NOT_RECONCILED);
    expect(result.status).toBe(CAPACITY_READINESS_STATUS.ATTENTION);
  });

  it('P84-R03 flags a range beyond generated coverage as notReady', async () => {
    await seedPool();
    const result = await query.getVendorReadiness({ vendorId: 'vendor-1', fromDate: '2027-05-01', toDate: '2027-05-07' });
    expect(result.pools[0].readiness.reasonCodes).toEqual(expect.arrayContaining([
      CAPACITY_READINESS_REASON.COVERAGE_GAP,
      CAPACITY_READINESS_REASON.NO_SELLABLE_SUPPLY,
    ]));
    expect(result.status).toBe(CAPACITY_READINESS_STATUS.NOT_READY);
  });

  it('P84-R04 scopes to the vendor and optional community and validates the range', async () => {
    await seedPool();
    expect((await query.getVendorReadiness({ vendorId: 'vendor-2' })).pools).toHaveLength(0);
    expect((await query.getVendorReadiness({ vendorId: 'vendor-1', communityId: 'community-9' })).pools).toHaveLength(0);
    await expect(query.getVendorReadiness({ vendorId: 'vendor-1', fromDate: '2027-01-04' })).rejects.toThrow('supplied together');
    await expect(query.getVendorReadiness({ vendorId: 'vendor-1', fromDate: '2027-01-01', toDate: '2027-03-01' }))
      .rejects.toThrow('must not exceed 31 days');
    await expect(getVendorCapacityReadiness({ httpMethod: 'GET' } as never)).resolves.toMatchObject({ error: { statusCode: 403 } });
  });
});

describe('evaluatePoolReadiness', () => {
  const pool = { coverageFrom: '2027-01-01', coverageThrough: '2027-03-01', obligationCoverage: 'reconciled' as const };
  const range = { fromDate: '2027-01-04', toDate: '2027-01-10' };
  const healthy = () => ({ ...emptyReadinessTotals(), sellableMinutes: 1000, availableMinutes: 1000 });

  it('is ready when generated, covered, supplied and conflict-free', () => {
    expect(evaluatePoolReadiness({ pool, generationStatus: 'ready', range, totals: healthy(), openConflicts: { count: 0, truncated: false } }))
      .toMatchObject({ status: 'ready', reasonCodes: [] });
  });

  it('needs attention for conflicts, deficits and blocked minutes', () => {
    const totals = { ...healthy(), deficitMinutes: 30, supplyConflictMinutes: 60, pendingMigrationMinutes: 45, salesBlockedMinutes: 15 };
    const result = evaluatePoolReadiness({ pool, generationStatus: 'generating', range, totals, openConflicts: { count: 2, truncated: false } });
    expect(result.status).toBe('attention');
    expect(result.reasonCodes).toEqual(['generating', 'openConflicts', 'overcommitted', 'supplyConflict', 'pendingMigration', 'salesBlocked']);
  });

  it('is notReady when never generated or generation failed', () => {
    expect(evaluatePoolReadiness({ pool, generationStatus: 'notGenerated', range, totals: emptyReadinessTotals(), openConflicts: { count: 0, truncated: false } }))
      .toMatchObject({ status: 'notReady', reasonCodes: ['notGenerated'] });
    expect(evaluatePoolReadiness({ pool, generationStatus: 'failed', range, totals: healthy(), openConflicts: { count: 0, truncated: false } }).status)
      .toBe('notReady');
  });

  it('takes the worst pool status for the vendor', () => {
    expect(overallReadiness(['ready', 'attention'])).toBe('attention');
    expect(overallReadiness(['attention', 'notReady', 'ready'])).toBe('notReady');
    expect(overallReadiness([])).toBe('notConfigured');
  });
});
