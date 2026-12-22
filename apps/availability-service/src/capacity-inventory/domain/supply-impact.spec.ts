import { buildSupply } from '../testing/supply-fixtures.test-helper';
import { reconcileDate } from './capacity-bucket';
import { planDate } from './capacity-plan';
import { OBLIGATION_COVERAGE, SUPPLY_ASSESSMENT_OUTCOME } from './constants';
import { assessSupplyImpact } from './supply-impact';

const MONDAY = '2027-01-04';

function plan(overrides: Parameters<typeof buildSupply>[0] = {}) {
  const supply = buildSupply(overrides);
  return planDate([{ commitmentId: supply.commitmentId, commitmentVersion: 1, cancelled: false, supply }], MONDAY, []).blocks;
}

function storedWith(demand: { heldMinutes?: number; soldMinutes?: number } = {}) {
  return reconcileDate([], plan(), {
    capacityPoolId: 'pool-1',
    timezone: 'Asia/Kolkata',
    revision: 1,
    now: '2027-01-01T00:00:00.000Z',
    cancelledCommitmentIds: new Set(),
  }).map((change) => ({ ...change.next, ...demand, version: 1 }));
}

describe('supply impact assessment', () => {
  it('P2-T28 reports no reduction when supply grows', () => {
    const result = assessSupplyImpact({
      stored: storedWith(),
      proposed: plan({ operationalBufferPercent: 0 }),
      obligationCoverage: OBLIGATION_COVERAGE.NOT_RECONCILED,
    });
    expect(result.outcome).toBe(SUPPLY_ASSESSMENT_OUTCOME.NO_REDUCTION);
  });

  it('P2-T29 is indeterminate for any reduction while legacy obligations are unreconciled', () => {
    const result = assessSupplyImpact({
      stored: storedWith(),
      proposed: plan({ operationalBufferPercent: 30 }),
      obligationCoverage: OBLIGATION_COVERAGE.NOT_RECONCILED,
    });
    expect(result.outcome).toBe(SUPPLY_ASSESSMENT_OUTCOME.INDETERMINATE);
    expect(result.reasons).toContain('legacyObligationsNotReconciled');
    expect(result.totalReducedMinutes).toBeGreaterThan(0);
  });

  it('P2-T30 reports a deficit when recorded demand exceeds proposed supply', () => {
    const result = assessSupplyImpact({
      stored: storedWith({ soldMinutes: 200 }),
      proposed: plan({ workingIntervals: [{ startTime: '09:00', endTime: '10:00' }], breakIntervals: [] }),
      obligationCoverage: OBLIGATION_COVERAGE.RECONCILED,
    });
    expect(result.outcome).toBe(SUPPLY_ASSESSMENT_OUTCOME.DEFICIT);
    expect(result.totalDeficitMinutes).toBeGreaterThan(0);
  });

  it('treats a reduction as safe only once obligations are reconciled', () => {
    const result = assessSupplyImpact({
      stored: storedWith(),
      proposed: plan({ operationalBufferPercent: 30 }),
      obligationCoverage: OBLIGATION_COVERAGE.RECONCILED,
    });
    expect(result.outcome).toBe(SUPPLY_ASSESSMENT_OUTCOME.REDUCTION_SAFE);
  });
});
