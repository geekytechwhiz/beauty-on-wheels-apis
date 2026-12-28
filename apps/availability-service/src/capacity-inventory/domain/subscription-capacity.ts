import { BLOCK_REASON, BUCKET_STATUS } from './constants';
import { bucketKey, type CapacityBucket } from './capacity-bucket';
import { commercialUsageKey, planAllocations, sellableFor, windowContains, type PlannerVisitWindow } from './allocation-planner';
import { resourceKey } from './keys';
import {
  AVAILABILITY_REASON,
  PACKAGE_AVAILABILITY_STATUS,
  SUBSCRIPTION_COUNT_CLASSIFICATION,
  emptySignals,
  type AvailabilityReason,
  type AvailabilitySignals,
  type PackageAvailabilityStatus,
  type SubscriptionCountClassification,
} from './package-availability';
import { serviceDates, type RecurrencePlan } from './recurrence';
import { CAPACITY_ERROR, type CapacityErrorCode } from './reservation-errors';

/** One sellable pool with its published buckets for the planning range. */
export interface CapacityCandidate {
  capacityPoolId: string;
  crewIds: readonly string[];
  recurrence: RecurrencePlan;
  buckets: readonly CapacityBucket[];
  coverageThrough?: string;
  commercialUsage?: ReadonlyMap<string, number>;
}

/** A pool excluded before planning (not published, regenerating, fenced). */
export interface CandidateFailure {
  capacityPoolId: string;
  code: CapacityErrorCode;
}

export interface EvaluationBudget {
  now: () => number;
  deadlineAt: number;
  maxPlannerRuns: number;
}

export interface SubscriptionCountInput {
  offeringId: string;
  visitWindow: PlannerVisitWindow;
  candidates: readonly CapacityCandidate[];
  failures: readonly CandidateFailure[];
  evaluationLimit: number;
  /** 0 disables `limited`; only an exact count at or below it is reported as limited. */
  limitedThreshold: number;
  budget: EvaluationBudget;
}

export const POOL_STOP = {
  LIMIT: 'limit',
  PROVEN: 'proven',
  FAILURE: 'failure',
  BUDGET: 'budget',
} as const;
export type PoolStop = (typeof POOL_STOP)[keyof typeof POOL_STOP];

export interface PoolCount {
  capacityPoolId: string;
  count: number;
  upperBound: number;
  stop: PoolStop;
  failureCode?: CapacityErrorCode;
  exact: boolean;
}

export interface SubscriptionCountResult {
  status: PackageAvailabilityStatus;
  availableSubscriptions?: number;
  countClassification: SubscriptionCountClassification;
  upperBound?: number;
  reasonCode?: AvailabilityReason;
  pools: PoolCount[];
  signals: AvailabilitySignals;
  plannerRuns: number;
}

/** Pre-planning rejections that say nothing about how much capacity exists. */
const INDETERMINATE_FAILURES: ReadonlySet<CapacityErrorCode> = new Set<CapacityErrorCode>([
  CAPACITY_ERROR.INVENTORY_NOT_READY,
  CAPACITY_ERROR.INVENTORY_GENERATION_IN_PROGRESS,
  CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS,
]);

/**
 * Allocation-independent ceiling on additional subscriptions in one pool.
 *
 * Every subscription consumes exactly `cycle.crewMinutes` from sellable buckets on
 * the cycle's eligible dates inside the visit window, whatever the placement, so
 * floor(available / demand) per cycle bounds every allocation. When a service is
 * due on every date it may use (fixed recurrence), each date must also carry that
 * service's duration for every subscription, which bounds per date. The minimum
 * over cycles and dates is the limiting constraint; averages are never used.
 *
 * On per-member supply an occurrence takes its duration from every simultaneous worker.
 * Commercial daily ceilings bound the occurrences on each date in the same way minutes do.
 */
export function subscriptionUpperBound(candidate: CapacityCandidate, offeringId: string, window: PlannerVisitWindow): number {
  const minutesByDate = new Map<string, number>();
  const runsByDate = new Map<string, number[]>();
  for (const run of contiguousRuns(candidate, offeringId, window)) {
    minutesByDate.set(run.date, (minutesByDate.get(run.date) ?? 0) + run.minutes);
    const runs = runsByDate.get(run.date) ?? [];
    runs.push(run.minutes);
    runsByDate.set(run.date, runs);
  }
  const perMember = candidate.buckets.every((bucket) => bucket.laneId !== undefined);
  const workersOf = (service: { requiredWorkers?: number }) => (perMember ? (service.requiredWorkers ?? 1) : 1);
  const visitsLeft = commercialVisitsLeft(candidate, offeringId, window);
  let bound = Number.POSITIVE_INFINITY;
  for (const cycle of candidate.recurrence.cycles) {
    const available = cycle.eligibleDates.reduce((sum, date) => sum + (minutesByDate.get(date) ?? 0), 0);
    const demand = cycle.services.reduce(
      (sum, service) => sum + service.occurrences * service.durationMinutes * workersOf(service),
      0,
    );
    bound = Math.min(bound, Math.floor(available / demand));
    const occurrences = cycle.services.reduce((sum, service) => sum + service.occurrences, 0);
    const visits = cycle.eligibleDates.reduce((sum, date) => sum + (visitsLeft.get(date) ?? Number.POSITIVE_INFINITY), 0);
    if (occurrences > 0) bound = Math.min(bound, Math.floor(visits / occurrences));
    const everyDate = cycle.services
      .map((service) => ({ service, dates: new Set(serviceDates(service, cycle)) }))
      .filter(({ service, dates }) => dates.size > 0 && service.occurrences === dates.size);
    for (const date of cycle.eligibleDates) {
      const due = everyDate.filter(({ dates }) => dates.has(date)).map(({ service }) => service);
      if (due.length === 0) continue;
      bound = Math.min(bound, Math.floor((visitsLeft.get(date) ?? Number.POSITIVE_INFINITY) / due.length));
      const minutes = due.reduce((sum, service) => sum + service.durationMinutes * workersOf(service), 0);
      bound = Math.min(bound, Math.floor((minutesByDate.get(date) ?? 0) / minutes));
    }
    for (const service of cycle.services) {
      if (service.occurrences === 0) continue;
      const slots = serviceDates(service, cycle).map((date) =>
        Math.floor(
          (runsByDate.get(date) ?? []).reduce((sum, minutes) => sum + Math.floor(minutes / service.durationMinutes), 0) / workersOf(service),
        ),
      );
      bound = Math.min(bound, serviceSlotBound(slots, service.occurrences, bound));
    }
  }
  return Number.isFinite(bound) ? bound : 0;
}

/** Visits per date the capped commitments may still sell. Dates with uncapped supply are absent. */
function commercialVisitsLeft(candidate: CapacityCandidate, offeringId: string, window: PlannerVisitWindow): Map<string, number> {
  const uncapped = new Set<string>();
  const limits = new Map<string, Map<string, number>>();
  for (const bucket of candidate.buckets) {
    if (bucket.capacityPoolId !== candidate.capacityPoolId || !sellableFor(bucket, offeringId, window)) continue;
    const offered = (bucket.commercialLimits ?? []).filter((limit) => limit.offeringIds.includes(offeringId));
    if (offered.length === 0 || offered.some((limit) => limit.maxVisitsPerDay === null)) {
      uncapped.add(bucket.date);
      continue;
    }
    const byCommitment = limits.get(bucket.date) ?? new Map<string, number>();
    for (const limit of offered) {
      const used = candidate.commercialUsage?.get(commercialUsageKey(bucket.date, limit.commitmentId)) ?? 0;
      byCommitment.set(limit.commitmentId, Math.max(0, limit.maxVisitsPerDay! - used));
    }
    limits.set(bucket.date, byCommitment);
  }
  return new Map(
    [...limits]
      .filter(([date]) => !uncapped.has(date))
      .map(([date, byCommitment]) => [date, [...byCommitment.values()].reduce((sum, value) => sum + value, 0)]),
  );
}

/**
 * Sellable minutes per maximal run of contiguous blocks (same date, crew and
 * productive interval). An occurrence never leaves its run, so a run fits at most
 * floor(minutes / duration) occurrences of one duration.
 */
function contiguousRuns(candidate: CapacityCandidate, offeringId: string, window: PlannerVisitWindow): Array<{ date: string; minutes: number }> {
  const sellable = candidate.buckets
    .filter((bucket) => bucket.capacityPoolId === candidate.capacityPoolId && sellableFor(bucket, offeringId, window))
    .sort((left, right) =>
      left.date !== right.date
        ? (left.date < right.date ? -1 : 1)
        : resourceKey(left) !== resourceKey(right)
          ? (resourceKey(left) < resourceKey(right) ? -1 : 1)
          : left.localStartTime < right.localStartTime
            ? -1
            : left.localStartTime > right.localStartTime
              ? 1
              : 0,
    );
  const runs: Array<{ date: string; minutes: number }> = [];
  let previous: CapacityBucket | undefined;
  for (const bucket of sellable) {
    const continues =
      previous !== undefined &&
      previous.date === bucket.date &&
      resourceKey(previous) === resourceKey(bucket) &&
      previous.productiveIntervalId === bucket.productiveIntervalId &&
      previous.localEndTime === bucket.localStartTime;
    if (continues) runs[runs.length - 1].minutes += bucket.availableMinutes;
    else runs.push({ date: bucket.date, minutes: bucket.availableMinutes });
    previous = bucket;
  }
  return runs;
}

/**
 * Largest N with N·k ≤ Σ_d min(slots_d, N): each subscription places k
 * occurrences of the service on distinct dates, so one date contributes at most
 * one occurrence per subscription. The slack is concave in N with value 0 at
 * N = 0, so the feasible N form a prefix and a forward scan finds the maximum.
 */
function serviceSlotBound(slots: readonly number[], occurrences: number, ceiling: number): number {
  const limit = Math.min(Number.isFinite(ceiling) ? ceiling : Number.MAX_SAFE_INTEGER, slots.reduce((sum, value) => sum + value, 0));
  let best = 0;
  for (let n = 1; n <= limit; n += 1) {
    const capacity = slots.reduce((sum, value) => sum + Math.min(value, n), 0);
    if (capacity < n * occurrences) break;
    best = n;
  }
  return best;
}

/** Minutes behind non-sellable eligible buckets. These block a `soldOut` claim instead of being sold around. */
export function eligibilitySignals(candidate: CapacityCandidate, offeringId: string, window: PlannerVisitWindow): {
  signals: AvailabilitySignals;
  eligibleBuckets: number;
} {
  const signals = emptySignals();
  const eligibleDates = new Set(candidate.recurrence.cycles.flatMap((cycle) => cycle.eligibleDates));
  let eligibleBuckets = 0;
  for (const bucket of candidate.buckets) {
    if (!eligibleDates.has(bucket.date) || bucket.retired) continue;
    if (bucket.primaryOfferingId !== offeringId && !bucket.supportedOfferingIds.includes(offeringId)) continue;
    if (!windowContains(window, bucket)) continue;
    eligibleBuckets += 1;
    if (bucket.status === BUCKET_STATUS.OVERCOMMITTED) signals.overcommittedBuckets += 1;
    if (bucket.status !== BUCKET_STATUS.SALES_BLOCKED) continue;
    if (bucket.blockReasons.includes(BLOCK_REASON.PENDING_ALLOCATION_MIGRATION)) signals.pendingMigrationMinutes += bucket.sellableMinutes;
    else if (bucket.blockReasons.includes(BLOCK_REASON.SUPPLY_CONFLICT)) signals.supplyConflictMinutes += bucket.sellableMinutes;
    else if (bucket.blockReasons.includes(BLOCK_REASON.COMMITMENT_SALES_BLOCKED)) signals.salesBlockedMinutes += bucket.sellableMinutes;
  }
  return { signals, eligibleBuckets };
}

function addSignals(target: AvailabilitySignals, source: AvailabilitySignals): void {
  target.salesBlockedMinutes += source.salesBlockedMinutes;
  target.supplyConflictMinutes += source.supplyConflictMinutes;
  target.pendingMigrationMinutes += source.pendingMigrationMinutes;
  target.overcommittedBuckets += source.overcommittedBuckets;
}

/** Applies a planned subscription to the isolated working copy exactly as a hold would. */
function applyAdvisoryHold(
  working: Map<string, CapacityBucket>,
  usage: Map<string, number>,
  plan: Extract<ReturnType<typeof planAllocations>, { ok: true }>,
): void {
  for (const occurrence of plan.occurrences) {
    const { commercial, date } = occurrence.parts[0];
    if (commercial) {
      const key = commercialUsageKey(date, commercial.commitmentId);
      usage.set(key, (usage.get(key) ?? 0) + 1);
    }
    for (const part of occurrence.parts) {
      const bucket = working.get(bucketKey(part));
      if (!bucket) throw new Error(`Planner returned an unknown bucket ${bucketKey(part)}`);
      bucket.availableMinutes -= part.crewMinutes;
      bucket.heldMinutes += part.crewMinutes;
      if (part.spanOut) bucket.spanOutLineId = 'advisory';
    }
  }
}

function countPool(
  candidate: CapacityCandidate,
  input: SubscriptionCountInput,
  limit: number,
  runs: { value: number },
): PoolCount {
  const upperBound = subscriptionUpperBound(candidate, input.offeringId, input.visitWindow);
  const copies = candidate.buckets.map((bucket) => ({ ...bucket, supportedOfferingIds: [...bucket.supportedOfferingIds] }));
  const working = new Map(copies.map((bucket) => [bucketKey(bucket), bucket]));
  const usage = new Map(candidate.commercialUsage ?? []);
  let count = 0;
  let stop: PoolStop;
  let failureCode: CapacityErrorCode | undefined;
  for (;;) {
    if (count >= limit) {
      stop = POOL_STOP.LIMIT;
      break;
    }
    // The first run always executes so a zero result carries the planner's failure classification.
    if (count > 0 && count >= upperBound) {
      stop = POOL_STOP.PROVEN;
      break;
    }
    if (runs.value >= input.budget.maxPlannerRuns || input.budget.now() > input.budget.deadlineAt) {
      stop = POOL_STOP.BUDGET;
      break;
    }
    runs.value += 1;
    const plan = planAllocations({
      capacityPoolId: candidate.capacityPoolId,
      offeringId: input.offeringId,
      visitWindow: input.visitWindow,
      recurrence: candidate.recurrence,
      buckets: copies,
      commercialUsage: usage,
      ...(candidate.coverageThrough ? { coverageThrough: candidate.coverageThrough } : {}),
    });
    if (!plan.ok) {
      stop = POOL_STOP.FAILURE;
      failureCode = plan.code;
      break;
    }
    applyAdvisoryHold(working, usage, plan);
    count += 1;
  }
  return {
    capacityPoolId: candidate.capacityPoolId,
    count,
    upperBound,
    stop,
    ...(failureCode ? { failureCode } : {}),
    exact: count === upperBound,
  };
}

/** Zero-count status, most-uncertain first: never claim sold out while any pool is undetermined. */
const ZERO_STATUS_PRECEDENCE: readonly PackageAvailabilityStatus[] = [
  PACKAGE_AVAILABILITY_STATUS.UNKNOWN,
  PACKAGE_AVAILABILITY_STATUS.INVENTORY_NOT_READY,
  PACKAGE_AVAILABILITY_STATUS.HORIZON_INSUFFICIENT,
  PACKAGE_AVAILABILITY_STATUS.SUPPLY_CONFLICT,
  PACKAGE_AVAILABILITY_STATUS.SALES_BLOCKED,
  PACKAGE_AVAILABILITY_STATUS.SOLD_OUT,
  PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED,
];

function zeroOutcome(
  pool: PoolCount,
  candidate: CapacityCandidate,
  input: SubscriptionCountInput,
): { status: PackageAvailabilityStatus; reasonCode: AvailabilityReason } {
  if (pool.stop === POOL_STOP.BUDGET) {
    return { status: PACKAGE_AVAILABILITY_STATUS.UNKNOWN, reasonCode: AVAILABILITY_REASON.EVALUATION_BUDGET_EXHAUSTED };
  }
  // The planner's own proof only compares total minutes; a zero slot bound also proves that fragmented minutes fit no visit.
  const failureCode =
    pool.failureCode === CAPACITY_ERROR.ALLOCATION_SEARCH_EXHAUSTED && pool.upperBound === 0 ? CAPACITY_ERROR.CAPACITY_UNAVAILABLE : pool.failureCode;
  switch (failureCode) {
    case CAPACITY_ERROR.ALLOCATION_SEARCH_EXHAUSTED:
      return { status: PACKAGE_AVAILABILITY_STATUS.UNKNOWN, reasonCode: AVAILABILITY_REASON.SEARCH_EXHAUSTED };
    case CAPACITY_ERROR.CAPACITY_HORIZON_INSUFFICIENT:
      return { status: PACKAGE_AVAILABILITY_STATUS.HORIZON_INSUFFICIENT, reasonCode: AVAILABILITY_REASON.HORIZON_NOT_COVERED };
    case CAPACITY_ERROR.CAPACITY_UNAVAILABLE: {
      const { signals, eligibleBuckets } = eligibilitySignals(candidate, input.offeringId, input.visitWindow);
      if (eligibleBuckets === 0) return { status: PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED, reasonCode: AVAILABILITY_REASON.NO_ELIGIBLE_SUPPLY };
      if (signals.pendingMigrationMinutes > 0) {
        return { status: PACKAGE_AVAILABILITY_STATUS.SUPPLY_CONFLICT, reasonCode: AVAILABILITY_REASON.PENDING_ALLOCATION_MIGRATION };
      }
      if (signals.supplyConflictMinutes > 0) return { status: PACKAGE_AVAILABILITY_STATUS.SUPPLY_CONFLICT, reasonCode: AVAILABILITY_REASON.SUPPLY_CONFLICT };
      if (signals.overcommittedBuckets > 0) return { status: PACKAGE_AVAILABILITY_STATUS.SUPPLY_CONFLICT, reasonCode: AVAILABILITY_REASON.OVERCOMMITTED };
      if (signals.salesBlockedMinutes > 0) {
        return { status: PACKAGE_AVAILABILITY_STATUS.SALES_BLOCKED, reasonCode: AVAILABILITY_REASON.COMMITMENT_SALES_BLOCKED };
      }
      return { status: PACKAGE_AVAILABILITY_STATUS.SOLD_OUT, reasonCode: AVAILABILITY_REASON.CAPACITY_EXHAUSTED };
    }
    default:
      return { status: PACKAGE_AVAILABILITY_STATUS.UNKNOWN, reasonCode: AVAILABILITY_REASON.EVALUATION_FAILED };
  }
}

function preplanningOutcome(code: CapacityErrorCode): { status: PackageAvailabilityStatus; reasonCode: AvailabilityReason } {
  if (code === CAPACITY_ERROR.INVENTORY_GENERATION_IN_PROGRESS) {
    return { status: PACKAGE_AVAILABILITY_STATUS.INVENTORY_NOT_READY, reasonCode: AVAILABILITY_REASON.INVENTORY_GENERATING };
  }
  if (code === CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS) {
    return { status: PACKAGE_AVAILABILITY_STATUS.INVENTORY_NOT_READY, reasonCode: AVAILABILITY_REASON.SUPPLY_CHANGE_IN_PROGRESS };
  }
  return { status: PACKAGE_AVAILABILITY_STATUS.INVENTORY_NOT_READY, reasonCode: AVAILABILITY_REASON.INVENTORY_NOT_GENERATED };
}

/**
 * How many additional complete subscriptions of one profile current inventory supports.
 *
 * Each pool is simulated on an isolated copy of its buckets with the same
 * `planAllocations` checkout uses: plan one subscription, apply it as an advisory
 * hold, plan the next, until the limit, a planner rejection or the budget. Real
 * inventory is never written. Counts from different pools are added only when the
 * pools share no crew, because checkout places each subscription inside one pool.
 */
export function countSubscriptions(input: SubscriptionCountInput): SubscriptionCountResult {
  const runs = { value: 0 };
  const signals = emptySignals();
  const pools: PoolCount[] = [];
  let remaining = input.evaluationLimit;
  for (const candidate of input.candidates) {
    addSignals(signals, eligibilitySignals(candidate, input.offeringId, input.visitWindow).signals);
    if (remaining <= 0) {
      const upperBound = subscriptionUpperBound(candidate, input.offeringId, input.visitWindow);
      pools.push({ capacityPoolId: candidate.capacityPoolId, count: 0, upperBound, stop: POOL_STOP.LIMIT, exact: upperBound === 0 });
      continue;
    }
    const pool = countPool(candidate, input, remaining, runs);
    pools.push(pool);
    remaining -= pool.count;
  }

  const counted = pools.filter((pool) => pool.count > 0);
  const crews = new Set<string>();
  let overlapping = false;
  for (const pool of counted) {
    const candidate = input.candidates.find((item) => item.capacityPoolId === pool.capacityPoolId)!;
    for (const crew of candidate.crewIds) {
      if (crews.has(crew)) overlapping = true;
      crews.add(crew);
    }
  }
  const total = overlapping
    ? Math.max(...counted.map((pool) => pool.count))
    : counted.reduce((sum, pool) => sum + pool.count, 0);
  const indeterminate = input.failures.some((failure) => INDETERMINATE_FAILURES.has(failure.code));
  const upperBound = indeterminate || overlapping ? undefined : pools.reduce((sum, pool) => sum + pool.upperBound, 0);

  if (total > 0) {
    const reported = Math.min(total, input.evaluationLimit);
    const exact = upperBound !== undefined && pools.every((pool) => pool.exact) && reported === upperBound;
    const countClassification = exact
      ? SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT
      : reported >= input.evaluationLimit
        ? SUBSCRIPTION_COUNT_CLASSIFICATION.CAPPED
        : SUBSCRIPTION_COUNT_CLASSIFICATION.FEASIBLE_LOWER_BOUND;
    const limited = exact && input.limitedThreshold > 0 && reported <= input.limitedThreshold;
    return {
      status: limited ? PACKAGE_AVAILABILITY_STATUS.LIMITED : PACKAGE_AVAILABILITY_STATUS.AVAILABLE,
      availableSubscriptions: reported,
      countClassification,
      ...(upperBound !== undefined ? { upperBound } : {}),
      pools,
      signals,
      plannerRuns: runs.value,
    };
  }

  const outcomes = [
    ...pools.map((pool) => zeroOutcome(pool, input.candidates.find((item) => item.capacityPoolId === pool.capacityPoolId)!, input)),
    ...input.failures.map((failure) => preplanningOutcome(failure.code)),
  ];
  if (outcomes.length === 0) {
    return {
      status: PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED,
      countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN,
      reasonCode: AVAILABILITY_REASON.NO_CAPACITY_POOL,
      pools,
      signals,
      plannerRuns: runs.value,
    };
  }
  const chosen = ZERO_STATUS_PRECEDENCE.map((status) => outcomes.find((outcome) => outcome.status === status)).find(Boolean)!;
  const confirmedZero = chosen.status === PACKAGE_AVAILABILITY_STATUS.SOLD_OUT && upperBound !== undefined;
  return {
    status: chosen.status,
    ...(confirmedZero ? { availableSubscriptions: 0 } : {}),
    countClassification: confirmedZero ? SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT : SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN,
    ...(upperBound !== undefined ? { upperBound } : {}),
    reasonCode: chosen.reasonCode,
    pools,
    signals,
    plannerRuns: runs.value,
  };
}

/**
 * Availability while the customer may still choose the weekdays. The first selection with room answers
 * "can this be bought"; sold out is reported only when every selection is. Selections share the same crews,
 * so counts are never added, and one selection's count is only a lower bound.
 */
export function countBestSelection(
  selections: ReadonlyArray<readonly CapacityCandidate[]>,
  input: Omit<SubscriptionCountInput, 'candidates'>,
): SubscriptionCountResult {
  if (selections.length === 1) return countSubscriptions({ ...input, candidates: selections[0] });
  const results: SubscriptionCountResult[] = [];
  let plannerRuns = 0;
  for (const candidates of selections) {
    const budget = { ...input.budget, maxPlannerRuns: input.budget.maxPlannerRuns - plannerRuns };
    const result = countSubscriptions({ ...input, candidates, budget });
    plannerRuns += result.plannerRuns;
    if ((result.availableSubscriptions ?? 0) > 0) {
      const { upperBound: _oneSelection, ...rest } = result;
      const exact = result.countClassification === SUBSCRIPTION_COUNT_CLASSIFICATION.EXACT;
      return {
        ...rest,
        plannerRuns,
        status: PACKAGE_AVAILABILITY_STATUS.AVAILABLE,
        countClassification: exact ? SUBSCRIPTION_COUNT_CLASSIFICATION.FEASIBLE_LOWER_BOUND : result.countClassification,
      };
    }
    results.push(result);
  }
  const undecided = ZERO_STATUS_PRECEDENCE.map((status) => results.find((result) => result.status === status)).find(Boolean);
  return { ...(undecided ?? results[0]), plannerRuns };
}
