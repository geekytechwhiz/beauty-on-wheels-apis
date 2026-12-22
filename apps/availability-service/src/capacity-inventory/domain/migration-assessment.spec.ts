import { auditWindows, parseSupplyFile } from '../scripts/assess-capacity-migration';
import { buildSupply } from '../testing/supply-fixtures.test-helper';
import type { CapacityPool } from './records';
import { ACTIVATION_BLOCKER, buildCapacityMigrationAssessment, MIGRATION_VERDICT } from './migration-assessment';

const horizon = { from: '2027-01-04', to: '2027-01-10' };
const now = new Date('2027-01-04T00:00:00Z');

function pool(overrides: Partial<CapacityPool> = {}): CapacityPool {
  return {
    capacityPoolId: 'pool-1',
    vendorId: 'vendor-1',
    communityId: 'community-1',
    timezone: 'Asia/Kolkata',
    crewIds: ['crew-a'],
    inventoryMode: 'shadow',
    obligationCoverage: 'notReconciled',
    blockBoundaries: [],
    desiredInventoryRevision: 2,
    activeInventoryRevision: 2,
    generationStatus: 'ready',
    coverageFrom: '2027-01-04',
    coverageThrough: '2027-01-31',
    version: 3,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    ...overrides,
  };
}

describe('capacity migration assessment', () => {
  it('computes expected sellable minutes from the latest supply version per commitment', () => {
    const report = buildCapacityMigrationAssessment({
      supplies: [buildSupply({ commitmentVersion: 1, operationalBufferPercent: 50 }), buildSupply({ commitmentVersion: 2 })],
      horizon,
      blockBoundaries: [],
      now,
    });
    expect(report.totals).toMatchObject({ pools: 1, commitments: 1, readyForShadow: 1 });
    // Five working days × floor(420 × 0.9).
    expect(report.pools[0].expected).toEqual({
      productiveMinutes: 2100,
      sellableMinutes: 1890,
      bufferMinutes: 210,
      crewDays: 5,
      supplyConflictSellableMinutes: 0,
    });
    expect(report.pools[0].commitments[0].commitmentVersion).toBe(2);
    expect(report.pools[0].obligationCoverage).toBe('notReconciled');
  });

  it('blocks pools with invalid supply or inconsistent identity and counts duplicate crew contributions', () => {
    const report = buildCapacityMigrationAssessment({
      supplies: [
        buildSupply({ capacityPoolId: 'pool-bad', timezone: 'Mars/Olympus' }),
        buildSupply({ commitmentId: 'c-1', capacityPoolId: 'pool-dup' }),
        buildSupply({ commitmentId: 'c-2', capacityPoolId: 'pool-dup' }),
        buildSupply({ commitmentId: 'c-3', capacityPoolId: 'pool-mixed' }),
        buildSupply({ commitmentId: 'c-4', capacityPoolId: 'pool-mixed', vendorId: 'vendor-2' }),
      ],
      horizon,
      blockBoundaries: [],
      now,
    });
    const byId = Object.fromEntries(report.pools.map((entry) => [entry.capacityPoolId, entry]));
    expect(byId['pool-bad'].blockers).toEqual(['invalidSupply']);
    expect(byId['pool-bad'].expected.sellableMinutes).toBe(0);
    expect(byId['pool-dup'].verdict).toBe(MIGRATION_VERDICT.READY_FOR_SHADOW);
    expect(byId['pool-dup'].duplicateContributions).toBe(10);
    expect(byId['pool-dup'].expected.productiveMinutes).toBe(2100);
    expect(byId['pool-mixed'].blockers).toEqual(['poolIdentityMismatch']);
    expect(report.totals.blocked).toBe(2);
  });

  it('distinguishes current shadow inventory from lagging inventory', () => {
    const generated = new Map([
      ['pool-1', { pool: pool(), openConflictCount: 0 }],
      ['pool-2', { pool: pool({ capacityPoolId: 'pool-2', activeInventoryRevision: 1 }), openConflictCount: 0 }],
      ['pool-3', { pool: pool({ capacityPoolId: 'pool-3' }), openConflictCount: 1 }],
      ['pool-4', { pool: null, openConflictCount: 0 }],
    ]);
    const report = buildCapacityMigrationAssessment({
      supplies: ['pool-1', 'pool-2', 'pool-3', 'pool-4'].map((capacityPoolId) =>
        buildSupply({ capacityPoolId, commitmentId: `c-${capacityPoolId}` }),
      ),
      horizon,
      blockBoundaries: [],
      generated,
      now,
    });
    expect(report.pools.map((entry) => entry.verdict)).toEqual([
      MIGRATION_VERDICT.SHADOW_CURRENT,
      MIGRATION_VERDICT.SHADOW_LAGGING,
      MIGRATION_VERDICT.SHADOW_LAGGING,
      MIGRATION_VERDICT.READY_FOR_SHADOW,
    ]);
    expect(report.pools[3].generated).toMatchObject({ exists: false });
  });

  it('accepts both a supply array and a getCapacityCommitmentSupply response', () => {
    const supply = buildSupply();
    expect(parseSupplyFile(JSON.stringify([supply]))).toEqual([supply]);
    expect(
      parseSupplyFile(
        JSON.stringify({ data: { items: [{ commitmentId: 'commitment-1', supply }, { commitmentId: 'gone', supply: null }] } }),
      ),
    ).toEqual([supply]);
    expect(() => parseSupplyFile('[{"commitmentId":1}]')).toThrow();
  });

  it('P3-T70 reports activation blockers without ever claiming obligation coverage is reconciled', () => {
    const report = buildCapacityMigrationAssessment({
      supplies: [
        buildSupply({ commitmentId: 'c-1', capacityPoolId: 'pool-1' }),
        buildSupply({ commitmentId: 'c-2', capacityPoolId: 'pool-dup' }),
        buildSupply({ commitmentId: 'c-3', capacityPoolId: 'pool-dup' }),
        buildSupply({ commitmentId: 'c-4', capacityPoolId: 'pool-drift' }),
      ],
      horizon,
      blockBoundaries: [],
      generated: new Map([
        ['pool-1', { pool: pool(), openConflictCount: 0, reservationAudit: { bucketsChecked: 10, driftBuckets: 0 } }],
        ['pool-drift', { pool: pool({ capacityPoolId: 'pool-drift' }), openConflictCount: 0, reservationAudit: { bucketsChecked: 10, driftBuckets: 2 } }],
      ]),
      reservationWorkflows: { attentionRequired: 1, overdueWorkflows: 0, overdueExpiries: 3 },
      now,
    });
    const byId = Object.fromEntries(report.pools.map((entry) => [entry.capacityPoolId, entry]));
    for (const entry of report.pools) {
      expect(entry.obligationCoverage).toBe('notReconciled');
      expect(entry.activationBlockers).toContain(ACTIVATION_BLOCKER.OBLIGATION_COVERAGE_NOT_RECONCILED);
    }
    expect(byId['pool-1'].activationBlockers).toEqual([ACTIVATION_BLOCKER.OBLIGATION_COVERAGE_NOT_RECONCILED]);
    expect(byId['pool-1'].generated).toMatchObject({ reservationBucketsChecked: 10, reservationDriftBuckets: 0 });
    expect(byId['pool-dup'].activationBlockers).toEqual(
      expect.arrayContaining([ACTIVATION_BLOCKER.DUPLICATE_SUPPLY, ACTIVATION_BLOCKER.SHADOW_NOT_CURRENT]),
    );
    // Duplicate supply sales-blocks the whole crew-date.
    expect(byId['pool-dup'].expected.supplyConflictSellableMinutes).toBe(byId['pool-dup'].expected.sellableMinutes);
    expect(byId['pool-1'].expected.supplyConflictSellableMinutes).toBe(0);
    expect(byId['pool-drift'].activationBlockers).toContain(ACTIVATION_BLOCKER.RESERVATION_BALANCE_DRIFT);
    expect(report.reservationWorkflows).toEqual({ attentionRequired: 1, overdueWorkflows: 0, overdueExpiries: 3 });
  });

  it('P3-T71 splits the horizon into audit windows the reservation audit accepts', () => {
    expect(auditWindows('2027-01-01', '2027-07-01', 93)).toEqual([
      { fromDate: '2027-01-01', toDate: '2027-04-03' },
      { fromDate: '2027-04-04', toDate: '2027-07-01' },
    ]);
    expect(auditWindows('2027-01-01', '2027-01-01', 93)).toEqual([{ fromDate: '2027-01-01', toDate: '2027-01-01' }]);
  });
});
