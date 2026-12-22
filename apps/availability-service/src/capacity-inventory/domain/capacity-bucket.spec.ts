import { buildSupply } from '../testing/supply-fixtures.test-helper';
import { reconcileDate, type CapacityBucket } from './capacity-bucket';
import { planDate } from './capacity-plan';
import { ADJUSTMENT_KIND, BLOCK_REASON, BUCKET_STATUS } from './constants';

const MONDAY = '2027-01-04';
const context = {
  capacityPoolId: 'pool-1',
  timezone: 'Asia/Kolkata',
  revision: 2,
  now: '2027-01-01T00:00:00.000Z',
  cancelledCommitmentIds: new Set<string>(),
};

function plannedFor(overrides: Parameters<typeof buildSupply>[0] = {}) {
  const supply = buildSupply(overrides);
  return planDate(
    [{ commitmentId: supply.commitmentId, commitmentVersion: supply.commitmentVersion, cancelled: false, supply }],
    MONDAY,
    [],
  ).blocks;
}

function stored(overrides: Parameters<typeof buildSupply>[0] = {}, demand: Partial<Pick<CapacityBucket, 'heldMinutes' | 'soldMinutes'>> = {}) {
  return reconcileDate([], plannedFor(overrides), { ...context, revision: 1 }).map((change) => ({
    ...change.next,
    ...demand,
    version: 1,
  }));
}

describe('capacity bucket reconciliation', () => {
  it('P2-T17 creates active buckets for a new plan', () => {
    const changes = reconcileDate([], plannedFor(), context);
    expect(changes).toHaveLength(2);
    expect(changes.every((change) => change.kind === ADJUSTMENT_KIND.CREATED)).toBe(true);
    expect(changes[0].next).toMatchObject({ status: BUCKET_STATUS.ACTIVE, heldMinutes: 0, soldMinutes: 0 });
    expect(changes[0].next.availableMinutes).toBe(changes[0].next.sellableMinutes);
  });

  it('P2-T18 is idempotent: an unchanged plan produces no writes', () => {
    expect(reconcileDate(stored(), plannedFor(), context)).toEqual([]);
  });

  it('P2-T19 preserves held and sold minutes when supply changes', () => {
    const existing = stored({}, { heldMinutes: 30, soldMinutes: 60 });
    const changes = reconcileDate(existing, plannedFor({ operationalBufferPercent: 20 }), context);
    expect(changes.length).toBeGreaterThan(0);
    for (const change of changes) {
      expect(change.next.heldMinutes).toBe(30);
      expect(change.next.soldMinutes).toBe(60);
      expect(change.kind).toBe(ADJUSTMENT_KIND.REDUCED);
    }
  });

  it('P2-T20 marks a reduced bucket overcommitted with a deficit instead of dropping demand', () => {
    const existing = stored({}, { soldMinutes: 200 });
    const changes = reconcileDate(existing, plannedFor({ workingIntervals: [{ startTime: '09:00', endTime: '11:00' }], breakIntervals: [] }), context);
    const morning = changes.find((change) => change.next.blockId === '0900-1300');
    expect(morning?.next).toMatchObject({ retired: true, sellableMinutes: 0, soldMinutes: 200, deficitMinutes: 200 });
    expect(morning?.next.status).toBe(BUCKET_STATUS.SUPERSEDED);
    const replacement = changes.find((change) => change.next.blockId === '0900-1100');
    expect(replacement?.next.blockReasons).toContain(BLOCK_REASON.PENDING_ALLOCATION_MIGRATION);
    expect(replacement?.next.status).toBe(BUCKET_STATUS.SALES_BLOCKED);
    expect(replacement?.next.availableMinutes).toBe(0);
  });

  it('P2-T21 keeps demand-free retired buckets as closed history with zero supply', () => {
    const existing = stored();
    const changes = reconcileDate(existing, [], context);
    expect(changes.map((change) => change.next.status)).toEqual([BUCKET_STATUS.CLOSED, BUCKET_STATUS.CLOSED]);
    expect(changes.every((change) => change.next.sellableMinutes === 0 && change.kind === ADJUSTMENT_KIND.RETIRED)).toBe(true);
  });

  it('P2-T22 marks buckets of a cancelled commitment cancelled, keeping balances', () => {
    const existing = stored({}, { heldMinutes: 15 });
    const changes = reconcileDate(existing, [], { ...context, cancelledCommitmentIds: new Set(['commitment-1']) });
    expect(changes.every((change) => change.next.status === BUCKET_STATUS.CANCELLED)).toBe(true);
    expect(changes.every((change) => change.next.blockReasons.includes(BLOCK_REASON.COMMITMENT_CANCELLED))).toBe(true);
    expect(changes[0].next).toMatchObject({ heldMinutes: 15, deficitMinutes: 15 });
  });

  it('P2-T23 blocks sale when the commitment is salesBlocked', () => {
    const changes = reconcileDate([], plannedFor({ salesBlocked: true }), context);
    expect(changes.every((change) => change.next.status === BUCKET_STATUS.SALES_BLOCKED)).toBe(true);
    expect(changes.every((change) => change.next.availableMinutes === 0)).toBe(true);
  });

  it('P2-T24 ranks overcommitted above salesBlocked', () => {
    const existing = stored({}, { soldMinutes: 1_000 });
    const changes = reconcileDate(existing, plannedFor({ salesBlocked: true }), context);
    expect(changes.every((change) => change.next.status === BUCKET_STATUS.OVERCOMMITTED)).toBe(true);
  });
});
