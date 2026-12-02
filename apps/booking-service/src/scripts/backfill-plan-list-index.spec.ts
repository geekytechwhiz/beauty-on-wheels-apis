import { planListGsi2 } from './backfill-plan-list-index';

describe('planListGsi2', () => {
  it('returns keys when a CustomerPlan is missing PLAN_LIST GSI2', () => {
    expect(planListGsi2({
      entityType: 'CustomerPlan',
      planId: 'plan-1',
      createdAt: '2026-10-28T00:00:00.000Z',
    })).toEqual({
      GSI2PK: 'PLAN_LIST',
      GSI2SK: 'PLAN#2026-10-28T00:00:00.000Z#plan-1',
    });
  });

  it('skips rows that already have the correct GSI2 keys', () => {
    expect(planListGsi2({
      entityType: 'CustomerPlan',
      planId: 'plan-1',
      createdAt: '2026-10-28T00:00:00.000Z',
      GSI2PK: 'PLAN_LIST',
      GSI2SK: 'PLAN#2026-10-28T00:00:00.000Z#plan-1',
    })).toBeNull();
  });

  it('ignores non-plan entity types', () => {
    expect(planListGsi2({
      entityType: 'PackageVisit',
      planId: 'plan-1',
      createdAt: '2026-10-28T00:00:00.000Z',
    })).toBeNull();
  });
});
