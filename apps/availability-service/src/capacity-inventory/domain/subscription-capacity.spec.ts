import { BLOCK_REASON, BUCKET_STATUS, CAPACITY_UNIT } from './constants';
import type { CapacityBucket } from './capacity-bucket';
import { buildAvailabilityProfile, PACKAGE_AVAILABILITY_STATUS, SUBSCRIPTION_COUNT_CLASSIFICATION } from './package-availability';
import { planRecurrence, type RecurrencePlan } from './recurrence';
import { CAPACITY_ERROR } from './reservation-errors';
import { affectedPoolId } from './availability-invalidation';
import { countSubscriptions, subscriptionUpperBound, type CapacityCandidate, type SubscriptionCountInput } from './subscription-capacity';
import { buildRequirements } from '../testing/reservation-fixtures.test-helper';

const WINDOW = { allDay: false, startTime: '09:00', endTime: '13:00' };

function bucket(overrides: Partial<CapacityBucket> & Pick<CapacityBucket, 'date'>): CapacityBucket {
  const base: CapacityBucket = {
    capacityPoolId: 'pool-1',
    date: overrides.date,
    crewId: 'crew-a',
    blockId: '0900-1300',
    timezone: 'Asia/Kolkata',
    capacityUnit: CAPACITY_UNIT.CREW_MINUTES,
    localStartTime: '09:00',
    localEndTime: '13:00',
    startAt: `${overrides.date}T03:30:00.000Z`,
    endAt: `${overrides.date}T07:30:00.000Z`,
    productiveIntervalId: 'interval-1',
    commitmentId: 'commitment-1',
    commitmentVersion: 1,
    primaryOfferingId: 'offering-1',
    supportedOfferingIds: ['offering-1'],
    productiveMinutes: 240,
    sellableMinutes: 216,
    bufferMinutes: 24,
    heldMinutes: 0,
    soldMinutes: 0,
    availableMinutes: 216,
    deficitMinutes: 0,
    status: BUCKET_STATUS.ACTIVE,
    blockReasons: [],
    retired: false,
    inventoryRevision: 1,
    version: 1,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  };
  return { ...base, ...overrides };
}

function recurrence(overrides: { services?: Array<{ serviceId: string; visitsPerPeriod: number; durationMinutes: number }>; preferredDays?: string[]; autoRenew?: boolean } = {}): RecurrencePlan {
  return planRecurrence({
    billingPeriod: 'monthly',
    autoRenew: overrides.autoRenew ?? false,
    planningStartDate: '2027-01-04',
    today: '2027-01-04',
    maxFutureStartDays: 7,
    horizonMonths: 2,
    services: (overrides.services ?? [{ serviceId: 'exterior-wash', visitsPerPeriod: 4, durationMinutes: 45 }]).map((service) => ({ name: service.serviceId, ...service })),
    preferredDays: overrides.preferredDays ?? ['MON', 'WED', 'FRI'],
  });
}

function fullCycleBuckets(plan: RecurrencePlan, overrides: Partial<CapacityBucket> = {}): CapacityBucket[] {
  return plan.cycles.flatMap((cycle) => cycle.eligibleDates.map((date) => bucket({ date, ...overrides })));
}

function candidate(plan: RecurrencePlan, buckets: CapacityBucket[], overrides: Partial<CapacityCandidate> = {}): CapacityCandidate {
  return {
    capacityPoolId: 'pool-1',
    crewIds: [...new Set(buckets.map((item) => item.crewId))],
    recurrence: plan,
    buckets,
    coverageThrough: '2027-06-30',
    ...overrides,
  };
}

function input(candidates: CapacityCandidate[], overrides: Partial<SubscriptionCountInput> = {}): SubscriptionCountInput {
  return {
    offeringId: 'offering-1',
    visitWindow: WINDOW,
    candidates,
    failures: [],
    evaluationLimit: 20,
    limitedThreshold: 0,
    budget: { now: () => 0, deadlineAt: 1, maxPlannerRuns: 500 },
    ...overrides,
  };
}

describe('availability profile', () => {
  it('P5-T01 profile hash is canonical: ordering of services, days, vendors and commitments does not matter', () => {
    const base = buildRequirements({
      services: [
        { serviceId: 'a', name: 'A', categoryId: 'c', visitsPerPeriod: 2, durationMinutes: 30 },
        { serviceId: 'b', name: 'B', categoryId: 'c', visitsPerPeriod: 1, durationMinutes: 60 },
      ],
      sales: { communityId: 'community-1', vendorId: 'vendor-1', fulfilmentVendorIds: ['vendor-2', 'vendor-1'], capacityCommitmentIds: ['c2', 'c1'] },
    });
    const reordered = {
      ...base,
      name: 'Renamed for marketing',
      services: [...base.services].reverse().map((service) => ({ ...service, name: `${service.name}!` })),
      visitWindow: { ...base.visitWindow, preferredDays: ['fri', 'MON', 'Wed'] },
      sales: { ...base.sales, fulfilmentVendorIds: ['vendor-1', 'vendor-2'], capacityCommitmentIds: ['c1', 'c2'] },
    };
    const left = buildAvailabilityProfile(base, '2027-01-04', false, 6);
    const right = buildAvailabilityProfile(reordered, '2027-01-04', false, 6);
    expect(left.profileHash).toMatch(/^[0-9a-f]{64}$/);
    expect(right.profileHash).toBe(left.profileHash);
    expect(left.vendorScope).toEqual(['vendor-1', 'vendor-2']);
  });

  it('P5-T02 vehicle type is not identity, but every feasibility input is', () => {
    const base = buildRequirements();
    const hash = (requirements = base, start = '2027-01-04', autoRenew = false, horizon = 6) =>
      buildAvailabilityProfile(requirements, start, autoRenew, horizon).profileHash;
    expect(hash({ ...base, vehicleType: 'suv' })).toBe(hash());
    const variants = [
      hash({ ...base, packageRevision: 4 }),
      hash({ ...base, services: [{ ...base.services[0], durationMinutes: 50 }] }),
      hash({ ...base, services: [{ ...base.services[0], visitsPerPeriod: 5 }] }),
      hash({ ...base, visitWindow: { ...base.visitWindow, endTime: '12:00' } }),
      hash({ ...base, visitWindow: { ...base.visitWindow, timezone: 'Asia/Dubai' } }),
      hash({ ...base, sales: { ...base.sales, capacityCommitmentIds: ['c9'] } }),
      hash({ ...base, sales: { ...base.sales, fulfilmentVendorIds: ['vendor-1', 'vendor-3'] } }),
      hash({ ...base, billingPeriod: 'weekly' }),
      hash(base, '2027-01-05'),
      hash(base, '2027-01-04', true),
      hash(base, '2027-01-04', false, 3),
    ];
    expect(new Set([...variants, hash()]).size).toBe(variants.length + 1);
  });
});

describe('subscription count engine', () => {
  it('P5-T03 proves an exact count when the simulated count meets the slot bound', () => {
    // Every Monday of the cycle is a visit, so each subscription takes one 45-minute slot per Monday (4 per bucket).
    const plan = recurrence({ services: [{ serviceId: 'exterior-wash', visitsPerPeriod: 5, durationMinutes: 45 }], preferredDays: ['MON'] });
    const buckets = fullCycleBuckets(plan);
    expect(subscriptionUpperBound(candidate(plan, buckets), 'offering-1', WINDOW)).toBe(4);
    const result = countSubscriptions(input([candidate(plan, buckets)]));
    expect(result).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.AVAILABLE, availableSubscriptions: 4, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT, upperBound: 4 });
  });

  it('P5-T03b a greedy placement below the proven bound is reported as a feasible lower bound, never as exact', () => {
    const plan = recurrence();
    const buckets = fullCycleBuckets(plan);
    // 14 eligible dates × 4 slots fit 14 subscriptions combinatorially; the checkout planner places them greedily.
    expect(subscriptionUpperBound(candidate(plan, buckets), 'offering-1', WINDOW)).toBe(14);
    const result = countSubscriptions(input([candidate(plan, buckets)]));
    expect(result.countClassification).toBe(SUBSCRIPTION_COUNT_CLASSIFICATION.FEASIBLE_LOWER_BOUND);
    expect(result.availableSubscriptions).toBe(12);
    expect(result.pools[0]).toMatchObject({ stop: 'failure', failureCode: CAPACITY_ERROR.ALLOCATION_SEARCH_EXHAUSTED, upperBound: 14 });
  });

  it('P5-T04 stops at the evaluation limit and reports a capped count', () => {
    const plan = recurrence();
    const result = countSubscriptions(input([candidate(plan, fullCycleBuckets(plan))], { evaluationLimit: 5 }));
    expect(result).toMatchObject({ availableSubscriptions: 5, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.CAPPED, plannerRuns: 5 });
  });

  it('P5-T05 a time or run budget yields a feasible lower bound, or unknown before any success', () => {
    const plan = recurrence();
    const partial = countSubscriptions(input([candidate(plan, fullCycleBuckets(plan))], { budget: { now: () => 0, deadlineAt: 1, maxPlannerRuns: 3 } }));
    expect(partial).toMatchObject({ availableSubscriptions: 3, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.FEASIBLE_LOWER_BOUND, status: PACKAGE_AVAILABILITY_STATUS.AVAILABLE });
    const none = countSubscriptions(input([candidate(plan, fullCycleBuckets(plan))], { budget: { now: () => 10, deadlineAt: 1, maxPlannerRuns: 3 } }));
    expect(none).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.UNKNOWN, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN, reasonCode: 'evaluationBudgetExhausted' });
    expect(none.availableSubscriptions).toBeUndefined();
  });

  it('P5-T06 shared inventory is never counted twice: overlapping pools take the maximum as a lower bound, disjoint pools add up exactly', () => {
    const plan = recurrence({ services: [{ serviceId: 'exterior-wash', visitsPerPeriod: 5, durationMinutes: 45 }], preferredDays: ['MON'] });
    const poolA = fullCycleBuckets(plan);
    const poolBShared = fullCycleBuckets(plan, { capacityPoolId: 'pool-2' });
    const overlapping = countSubscriptions(
      input([candidate(plan, poolA), candidate(plan, poolBShared, { capacityPoolId: 'pool-2', crewIds: ['crew-a'] })]),
    );
    expect(overlapping).toMatchObject({ availableSubscriptions: 4, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.FEASIBLE_LOWER_BOUND });
    expect(overlapping.upperBound).toBeUndefined();
    const poolBDisjoint = fullCycleBuckets(plan, { capacityPoolId: 'pool-2', crewId: 'crew-b' });
    const disjoint = countSubscriptions(input([candidate(plan, poolA), candidate(plan, poolBDisjoint, { capacityPoolId: 'pool-2' })]));
    expect(disjoint).toMatchObject({ availableSubscriptions: 8, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT, upperBound: 8 });
    // The limit is shared across pools, not applied per pool.
    const capped = countSubscriptions(input([candidate(plan, poolA), candidate(plan, poolBDisjoint, { capacityPoolId: 'pool-2' })], { evaluationLimit: 6 }));
    expect(capped).toMatchObject({ availableSubscriptions: 6, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.CAPPED });
    expect(capped.pools.map((pool) => pool.count)).toEqual([4, 2]);
  });

  it('P5-T07 sold out only with minute proof, reported as an exact zero', () => {
    const plan = recurrence();
    const buckets = fullCycleBuckets(plan, { heldMinutes: 200, availableMinutes: 16 });
    const result = countSubscriptions(input([candidate(plan, buckets)]));
    expect(result).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.SOLD_OUT, availableSubscriptions: 0, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT, reasonCode: 'capacityExhausted' });
  });

  it('P5-T08 inventory that ends before the subscription does is horizon-insufficient, not sold out', () => {
    const plan = recurrence({ autoRenew: true });
    const firstCycleOnly = plan.cycles[0].eligibleDates.map((date) => bucket({ date }));
    const result = countSubscriptions(input([candidate(plan, firstCycleOnly, { coverageThrough: plan.cycles[0].endDateExclusive })]));
    expect(result).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.HORIZON_INSUFFICIENT, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN });
    expect(result.availableSubscriptions).toBeUndefined();
  });

  it('P5-T09 commitment sales blocks report salesBlocked instead of sold out', () => {
    const plan = recurrence();
    const buckets = fullCycleBuckets(plan, { status: BUCKET_STATUS.SALES_BLOCKED, availableMinutes: 0, blockReasons: [BLOCK_REASON.COMMITMENT_SALES_BLOCKED] });
    const result = countSubscriptions(input([candidate(plan, buckets)]));
    expect(result).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.SALES_BLOCKED, reasonCode: 'commitmentSalesBlocked' });
    expect(result.signals.salesBlockedMinutes).toBe(14 * 216);
  });

  it('P5-T10 supply conflicts, pending migrations and overcommitment report supplyConflict', () => {
    const plan = recurrence();
    const cases: Array<[Partial<CapacityBucket>, string]> = [
      [{ status: BUCKET_STATUS.SALES_BLOCKED, availableMinutes: 0, blockReasons: [BLOCK_REASON.SUPPLY_CONFLICT] }, 'supplyConflict'],
      [{ status: BUCKET_STATUS.SALES_BLOCKED, availableMinutes: 0, blockReasons: [BLOCK_REASON.PENDING_ALLOCATION_MIGRATION] }, 'pendingAllocationMigration'],
      [{ status: BUCKET_STATUS.OVERCOMMITTED, availableMinutes: 0, heldMinutes: 300, deficitMinutes: 84 }, 'overcommitted'],
    ];
    for (const [overrides, reason] of cases) {
      const result = countSubscriptions(input([candidate(plan, fullCycleBuckets(plan, overrides))]));
      expect(result).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.SUPPLY_CONFLICT, reasonCode: reason });
    }
  });

  it('P5-T11 no eligible supply (offering, window) is notSupported', () => {
    const plan = recurrence();
    const otherOffering = countSubscriptions(input([candidate(plan, fullCycleBuckets(plan, { primaryOfferingId: 'other', supportedOfferingIds: ['other'] }))]));
    expect(otherOffering).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED, reasonCode: 'noEligibleSupply' });
    const afternoon = countSubscriptions(input([candidate(plan, fullCycleBuckets(plan, { localStartTime: '14:00', localEndTime: '17:00', blockId: '1400-1700' }))]));
    expect(afternoon.status).toBe(PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED);
  });

  it('P5-T12 status precedence never claims sold out while any pool is undetermined', () => {
    const plan = recurrence();
    const soldOutPool = candidate(plan, fullCycleBuckets(plan, { heldMinutes: 216, availableMinutes: 0 }));
    const notReady = countSubscriptions(input([soldOutPool], { failures: [{ capacityPoolId: 'pool-9', code: CAPACITY_ERROR.INVENTORY_GENERATION_IN_PROGRESS }] }));
    expect(notReady).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.INVENTORY_NOT_READY, reasonCode: 'inventoryGenerating', countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN });
    const fenced = countSubscriptions(input([], { failures: [{ capacityPoolId: 'pool-9', code: CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS }] }));
    expect(fenced).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.INVENTORY_NOT_READY, reasonCode: 'supplyChangeInProgress' });
    const budget = countSubscriptions(input([soldOutPool], { budget: { now: () => 10, deadlineAt: 1, maxPlannerRuns: 1 }, failures: [{ capacityPoolId: 'pool-9', code: CAPACITY_ERROR.INVENTORY_NOT_READY }] }));
    expect(budget.status).toBe(PACKAGE_AVAILABILITY_STATUS.UNKNOWN);
  });

  it('P5-T13 a community without a serving pool is notSupported', () => {
    expect(countSubscriptions(input([]))).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED, reasonCode: 'noCapacityPool' });
  });

  it('P5-T14 the simulation never mutates the inventory it reads', () => {
    const plan = recurrence();
    const buckets = fullCycleBuckets(plan);
    const snapshot = JSON.stringify(buckets);
    countSubscriptions(input([candidate(plan, buckets)]));
    expect(JSON.stringify(buckets)).toBe(snapshot);
  });

  it('P5-T15 limited is reported only for an exact count at or below the threshold', () => {
    const plan = recurrence();
    const scarce = plan.cycles[0].eligibleDates.slice(0, 4).map((date) => bucket({ date }));
    expect(countSubscriptions(input([candidate(plan, scarce)], { limitedThreshold: 5 }))).toMatchObject({ status: PACKAGE_AVAILABILITY_STATUS.LIMITED, availableSubscriptions: 4, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT });
    expect(countSubscriptions(input([candidate(plan, scarce)], { limitedThreshold: 0 })).status).toBe(PACKAGE_AVAILABILITY_STATUS.AVAILABLE);
    expect(countSubscriptions(input([candidate(plan, fullCycleBuckets(plan))], { limitedThreshold: 5, evaluationLimit: 3 })).status).toBe(PACKAGE_AVAILABILITY_STATUS.AVAILABLE);
  });

  it('P5-T16 a service due on every eligible date is bounded by the scarcest date', () => {
    const plan = recurrence({ services: [{ serviceId: 'daily', visitsPerPeriod: 14, durationMinutes: 60 }] });
    const buckets = fullCycleBuckets(plan);
    buckets[5] = { ...buckets[5], availableMinutes: 60, heldMinutes: 156 };
    expect(subscriptionUpperBound(candidate(plan, buckets), 'offering-1', WINDOW)).toBe(1);
    expect(countSubscriptions(input([candidate(plan, buckets)]))).toMatchObject({ availableSubscriptions: 1, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT });
  });

  it('P5-T17 occurrences longer than one block chain across contiguous blocks and the bound follows the run', () => {
    const plan = recurrence({ services: [{ serviceId: 'detail', visitsPerPeriod: 1, durationMinutes: 150 }], preferredDays: ['MON'] });
    const dates = plan.cycles[0].eligibleDates;
    const buckets = dates.flatMap((date) => [
      bucket({ date, blockId: '0900-1100', localStartTime: '09:00', localEndTime: '11:00', sellableMinutes: 108, availableMinutes: 108 }),
      bucket({ date, blockId: '1100-1300', localStartTime: '11:00', localEndTime: '13:00', sellableMinutes: 108, availableMinutes: 108 }),
    ]);
    // One 150-minute run per date (216 contiguous minutes), so one subscription per Monday.
    expect(subscriptionUpperBound(candidate(plan, buckets), 'offering-1', WINDOW)).toBe(dates.length);
    expect(countSubscriptions(input([candidate(plan, buckets)]))).toMatchObject({ availableSubscriptions: dates.length, countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT });
  });
});

describe('invalidation fingerprints', () => {
  const image = (overrides: Record<string, unknown> = {}) => ({ entityType: 'CapacityBucket', ...bucket({ date: '2027-01-06' }), ...overrides });

  it('P5-T18 a hold turning into a sale with unchanged balances is skipped; availability changes are not', () => {
    const held = image({ heldMinutes: 45, availableMinutes: 171, version: 2 });
    expect(affectedPoolId(held, image({ heldMinutes: 0, soldMinutes: 45, availableMinutes: 171, version: 3, renewalReservedMinutes: 0 }))).toBeUndefined();
    expect(affectedPoolId(image(), held)).toBe('pool-1');
    expect(affectedPoolId(held, image({ heldMinutes: 45, availableMinutes: 171, spanOutLineId: 'line-1' }))).toBe('pool-1');
    expect(affectedPoolId(image(), image({ status: BUCKET_STATUS.SALES_BLOCKED, blockReasons: [BLOCK_REASON.SUPPLY_CONFLICT], availableMinutes: 0 }))).toBe('pool-1');
    expect(affectedPoolId(undefined, image())).toBe('pool-1');
  });

  it('P5-T19 pool readiness changes invalidate; bookkeeping-only writes and other entities do not', () => {
    const pool = { entityType: 'CapacityPool', capacityPoolId: 'pool-1', inventoryMode: 'shadow', activeInventoryRevision: 1, desiredInventoryRevision: 1, coverageThrough: '2027-03-04', version: 3 };
    expect(affectedPoolId(pool, { ...pool, version: 4, updatedAt: 'x' })).toBeUndefined();
    expect(affectedPoolId(pool, { ...pool, desiredInventoryRevision: 2 })).toBe('pool-1');
    expect(affectedPoolId(pool, { ...pool, supplyFenceId: 'fence-1', supplyFenceExpiresAt: '2027-01-04T00:35:00Z' })).toBe('pool-1');
    expect(affectedPoolId(pool, { ...pool, coverageThrough: '2027-04-04' })).toBe('pool-1');
    expect(affectedPoolId(undefined, { entityType: 'PlanCapacityReservation', capacityPoolId: 'pool-1' })).toBeUndefined();
    expect(affectedPoolId(undefined, { entityType: 'PackageAvailabilityProjection' })).toBeUndefined();
  });
});
