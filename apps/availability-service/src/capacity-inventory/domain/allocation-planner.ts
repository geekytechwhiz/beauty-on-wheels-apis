import { clockMinutes } from '@api-hub/event-platform';

import { BUCKET_STATUS } from './constants';
import { bucketKey, type CapacityBucket } from './capacity-bucket';
import { serviceDates, type BillingCycleDemand, type RecurrencePlan } from './recurrence';
import { CAPACITY_ERROR, type CapacityErrorCode } from './reservation-errors';
import { resourceKey } from './keys';
import type { BucketAllocation } from './reservation-records';

export interface PlannerVisitWindow {
  allDay: boolean;
  startTime?: string;
  endTime?: string;
}

export interface AllocationPlannerInput {
  capacityPoolId: string;
  offeringId: string;
  visitWindow: PlannerVisitWindow;
  recurrence: RecurrencePlan;
  /** All stored buckets of the pool for the planning range (any status). */
  buckets: readonly CapacityBucket[];
  coverageThrough?: string;
  /** Visits already sold per `commercialUsageKey(date, commitmentId)`. */
  commercialUsage?: ReadonlyMap<string, number>;
  /** Renewals of existing customers are counted against the commercial ceiling but never refused by it. */
  ignoreCommercialLimits?: boolean;
  /** Crews that already serve this customer; used before any other crew that fits. */
  preferredCrewIds?: readonly string[];
  /** Internal: single-visit feasibility check while classifying a failure. */
  isProbe?: boolean;
}

/** Extra planner runs allowed to keep one customer with one crew. */
const MAX_LEAD_CREWS = 5;

export function commercialUsageKey(date: string, commitmentId: string): string {
  return `${date}#${commitmentId}`;
}

export interface PlannedOccurrence {
  billingCycle: number;
  cycleOccurrence: number;
  serviceId: string;
  durationMinutes: number;
  serviceDate: string;
  crewId: string;
  parts: BucketAllocation[];
  /** Minutes taken from inventory: duration x simultaneous workers. */
  crewMinutes: number;
}

export type AllocationPlanResult =
  | { ok: true; occurrences: PlannedOccurrence[]; distinctCrewCount: number }
  | {
      ok: false;
      code: CapacityErrorCode;
      message: string;
      details: { billingCycle: number; serviceId: string; requiredMinutes: number; availableMinutes: number };
    };

interface WorkingBucket {
  bucket: CapacityBucket;
  available: number;
  /** Planned or existing demand present (blocks use as a fully-consumed middle span). */
  hasDemand: boolean;
  spanOut: boolean;
}

export function windowContains(window: PlannerVisitWindow, bucket: CapacityBucket): boolean {
  if (window.allDay) return true;
  if (!window.startTime || !window.endTime) return false;
  return (
    clockMinutes(bucket.localStartTime) >= clockMinutes(window.startTime) &&
    clockMinutes(bucket.localEndTime) <= clockMinutes(window.endTime)
  );
}

export function sellableFor(bucket: CapacityBucket, offeringId: string, window: PlannerVisitWindow): boolean {
  return (
    bucket.status === BUCKET_STATUS.ACTIVE &&
    !bucket.retired &&
    bucket.availableMinutes > 0 &&
    (bucket.primaryOfferingId === offeringId || bucket.supportedOfferingIds.includes(offeringId)) &&
    windowContains(window, bucket)
  );
}

function contiguous(left: CapacityBucket, right: CapacityBucket): boolean {
  return (
    resourceKey(left) === resourceKey(right) &&
    left.productiveIntervalId === right.productiveIntervalId &&
    left.localEndTime === right.localStartTime
  );
}

function part(working: WorkingBucket, minutes: number, spanOut: boolean): BucketAllocation {
  const { bucket } = working;
  return {
    capacityPoolId: bucket.capacityPoolId,
    date: bucket.date,
    crewId: bucket.crewId,
    blockId: bucket.blockId,
    localStartTime: bucket.localStartTime,
    localEndTime: bucket.localEndTime,
    crewMinutes: minutes,
    expectedSupplyRevision: bucket.inventoryRevision,
    spanOut,
  };
}

/**
 * Deterministic crew-minute allocation for every occurrence of a plan within one pool.
 *
 * Physical feasibility model (documented in CAPACITY_RESERVATIONS.md):
 * - A bucket is one contiguous block of one crew; work inside it can always be
 *   sequenced when the sum of its allocations stays within sellable minutes.
 * - An occurrence normally fits inside one bucket that lies entirely inside the
 *   customer visit window.
 * - Otherwise it may run across consecutive contiguous blocks of the same crew and
 *   productive interval: it takes the tail of the first block, the whole of any
 *   middle blocks (which must be empty) and the head of the last. At most one
 *   occurrence may cross each block boundary (`spanOut` token on the earlier block).
 * - Work is never split across crews or dates.
 *
 * - Workforce-based supply has one bucket set per team member. A service that needs k
 *   simultaneous workers takes its duration from k members with the same block interval,
 *   always from the same fixed group of k members, so the joint work can be scheduled
 *   back to back before any single-worker work. A crew that works as one unit already
 *   brings all its members and is charged once.
 * - A commitment may cap the visits sold per date. The cap and the minutes must both allow
 *   the occurrence.
 *
 * Occurrences of a service are spread evenly over the cycle's preferred dates, with
 * the nearest alternative date when the ideal one is full; at most one occurrence
 * of the same service per date. A service with its own rule uses only the rule's dates.
 * Longer services are placed first. Crews that already serve the customer are preferred,
 * then crews already used by the plan, then the tightest fit.
 */
export function planAllocations(input: AllocationPlannerInput): AllocationPlanResult {
  const byDate = new Map<string, WorkingBucket[]>();
  for (const bucket of input.buckets) {
    if (bucket.capacityPoolId !== input.capacityPoolId) continue;
    const usable = sellableFor(bucket, input.offeringId, input.visitWindow);
    const working: WorkingBucket = {
      bucket,
      available: usable ? bucket.availableMinutes : 0,
      hasDemand: bucket.heldMinutes + bucket.soldMinutes > 0,
      spanOut: bucket.spanOutLineId !== undefined,
    };
    const list = byDate.get(bucket.date) ?? [];
    list.push(working);
    byDate.set(bucket.date, list);
  }
  for (const list of byDate.values()) {
    list.sort((left, right) =>
      resourceKey(left.bucket) === resourceKey(right.bucket)
        ? clockMinutes(left.bucket.localStartTime) - clockMinutes(right.bucket.localStartTime)
        : resourceKey(left.bucket) < resourceKey(right.bucket)
          ? -1
          : 1,
    );
  }

  const commercialUsed = new Map(input.commercialUsage ?? []);
  /**
   * Commitment to charge for one visit in this bucket: undefined = the supply carries no
   * commercial terms, null = every commitment serving the offering is sold out on that date.
   */
  function commercialCharge(bucket: CapacityBucket): string | null | undefined {
    const limits = (bucket.commercialLimits ?? []).filter((limit) => limit.offeringIds.includes(input.offeringId));
    if (limits.length === 0) return undefined;
    const open = limits.find(
      (limit) =>
        limit.maxVisitsPerDay === null ||
        (commercialUsed.get(commercialUsageKey(bucket.date, limit.commitmentId)) ?? 0) < limit.maxVisitsPerDay,
    );
    if (open) return open.commitmentId;
    return input.ignoreCommercialLimits ? limits[0].commitmentId : null;
  }
  function charge(parts: BucketAllocation[], bucket: CapacityBucket): BucketAllocation[] {
    const commitmentId = commercialCharge(bucket);
    if (!commitmentId) return parts;
    const { maxVisitsPerDay } = bucket.commercialLimits!.find((item) => item.commitmentId === commitmentId)!;
    const enforced = maxVisitsPerDay !== null && !input.ignoreCommercialLimits;
    const [first, ...rest] = parts;
    return [
      { ...first, commercial: { commitmentId, ...(enforced ? { maxVisitsPerDay } : {}) } },
      ...rest,
    ];
  }
  const recordCharge = (parts: readonly BucketAllocation[]) => {
    const { commercial, date } = parts[0];
    if (!commercial) return;
    const key = commercialUsageKey(date, commercial.commitmentId);
    commercialUsed.set(key, (commercialUsed.get(key) ?? 0) + 1);
  };

  const usedCrews = new Set<string>();
  const knownCrews = new Set<string>(input.preferredCrewIds ?? []);
  /** 0 = already serves the customer, 1 = already in this plan, 2 = any other crew. */
  const familiarity = (crewId: string) => (knownCrews.has(crewId) ? 0 : usedCrews.has(crewId) ? 1 : 2);
  const occurrences: PlannedOccurrence[] = [];

  const usableInWindow = (working: WorkingBucket) =>
    working.available > 0 &&
    sellableFor(working.bucket, input.offeringId, input.visitWindow) &&
    commercialCharge(working.bucket) !== null;

  /** k members of one team with the same block interval, from fixed groups of k in lane order. */
  function placeTeam(list: readonly WorkingBucket[], duration: number, workers: number) {
    const intervals = new Map<string, WorkingBucket[]>();
    for (const working of list) {
      if (working.bucket.laneId === undefined || working.bucket.retired) continue;
      const key = `${working.bucket.crewId}|${working.bucket.localStartTime}|${working.bucket.localEndTime}`;
      intervals.set(key, [...(intervals.get(key) ?? []), working]);
    }
    const groups: WorkingBucket[][] = [];
    for (const members of intervals.values()) {
      for (let index = 0; index + workers <= members.length; index += workers) {
        const group = members.slice(index, index + workers);
        if (group.every((working) => usableInWindow(working) && working.available >= duration)) groups.push(group);
      }
    }
    const free = (group: readonly WorkingBucket[]) => group.reduce((sum, working) => sum + working.available, 0);
    groups.sort((left, right) => familiarity(left[0].bucket.crewId) - familiarity(right[0].bucket.crewId) || free(left) - free(right) || (bucketKey(left[0].bucket) < bucketKey(right[0].bucket) ? -1 : 1));
    const chosen = groups[0];
    if (!chosen) return null;
    return {
      crewId: chosen[0].bucket.crewId,
      parts: charge(chosen.map((working) => part(working, duration, false)), chosen[0].bucket),
      apply: () => {
        for (const working of chosen) {
          working.available -= duration;
          working.hasDemand = true;
        }
      },
    };
  }

  function placeOn(date: string, duration: number, workers: number): { crewId: string; parts: BucketAllocation[]; apply: () => void } | null {
    const all = byDate.get(date) ?? [];
    if (workers > 1) {
      const team = placeTeam(all, duration, workers);
      if (team) return team;
    }
    const list = workers > 1 ? all.filter((working) => working.bucket.laneId === undefined) : all;
    const singles = list
      .filter((working) => usableInWindow(working) && working.available >= duration)
      .sort((left, right) => {
        const known = familiarity(left.bucket.crewId) - familiarity(right.bucket.crewId);
        if (known !== 0) return known;
        if (left.available !== right.available) return left.available - right.available;
        return bucketKey(left.bucket) < bucketKey(right.bucket) ? -1 : 1;
      });
    if (singles.length > 0) {
      const chosen = singles[0];
      return {
        crewId: chosen.bucket.crewId,
        parts: charge([part(chosen, duration, false)], chosen.bucket),
        apply: () => {
          chosen.available -= duration;
          chosen.hasDemand = true;
        },
      };
    }

    const chains: WorkingBucket[][] = [];
    for (let start = 0; start < list.length; start += 1) {
      const first = list[start];
      if (!usableInWindow(first) || first.spanOut) continue;
      const chain = [first];
      let total = first.available;
      for (let next = start + 1; next < list.length && total < duration; next += 1) {
        const previous = chain[chain.length - 1];
        const candidate = list[next];
        if (!contiguous(previous.bucket, candidate.bucket) || !usableInWindow(candidate)) break;
        if (chain.length > 1 && (previous.hasDemand || previous.spanOut || previous.available !== previous.bucket.sellableMinutes)) break;
        chain.push(candidate);
        total += candidate.available;
      }
      if (chain.length < 2 || total < duration) continue;
      const middles = chain.slice(1, -1);
      if (middles.some((working) => working.hasDemand || working.spanOut || working.available !== working.bucket.sellableMinutes)) continue;
      chains.push(chain);
    }
    chains.sort((left, right) => {
      const known = familiarity(left[0].bucket.crewId) - familiarity(right[0].bucket.crewId);
      if (known !== 0) return known;
      if (left.length !== right.length) return left.length - right.length;
      return bucketKey(left[0].bucket) < bucketKey(right[0].bucket) ? -1 : 1;
    });
    const chain = chains[0];
    if (!chain) return null;
    let remaining = duration;
    const takes = chain.map((working, index) => {
      const take = index === chain.length - 1 ? remaining : working.available;
      remaining -= take;
      return take;
    });
    return {
      crewId: chain[0].bucket.crewId,
      parts: charge(chain.map((working, index) => part(working, takes[index], index < chain.length - 1)), chain[0].bucket),
      apply: () => {
        chain.forEach((working, index) => {
          working.available -= takes[index];
          working.hasDemand = true;
          if (index < chain.length - 1) working.spanOut = true;
        });
      },
    };
  }

  for (const cycle of input.recurrence.cycles) {
    const services = [...cycle.services].sort((left, right) =>
      left.durationMinutes !== right.durationMinutes
        ? right.durationMinutes - left.durationMinutes
        : left.serviceId < right.serviceId
          ? -1
          : 1,
    );
    for (const service of services) {
      const dates = serviceDates(service, cycle);
      const usedDates = new Set<string>();
      for (let occurrence = 0; occurrence < service.occurrences; occurrence += 1) {
        const ideal = Math.floor(((occurrence + 0.5) * dates.length) / service.occurrences);
        const order = dates
          .map((date, index) => ({ date, index }))
          .filter((candidate) => !usedDates.has(candidate.date))
          .sort((left, right) => Math.abs(left.index - ideal) - Math.abs(right.index - ideal) || left.index - right.index);
        let placed = false;
        for (const candidate of order) {
          const placement = placeOn(candidate.date, service.durationMinutes, service.requiredWorkers ?? 1);
          if (!placement) continue;
          placement.apply();
          recordCharge(placement.parts);
          usedDates.add(candidate.date);
          usedCrews.add(placement.crewId);
          occurrences.push({
            billingCycle: cycle.billingCycle,
            cycleOccurrence: occurrence + 1,
            serviceId: service.serviceId,
            durationMinutes: service.durationMinutes,
            serviceDate: candidate.date,
            crewId: placement.crewId,
            parts: placement.parts,
            crewMinutes: placement.parts.reduce((sum, item) => sum + item.crewMinutes, 0),
          });
          placed = true;
          break;
        }
        if (!placed) return classifyFailure(input, cycle.billingCycle, service.serviceId);
      }
    }
  }

  occurrences.sort((left, right) =>
    left.serviceDate !== right.serviceDate
      ? left.serviceDate < right.serviceDate
        ? -1
        : 1
      : left.serviceId < right.serviceId
        ? -1
        : left.serviceId > right.serviceId
          ? 1
          : left.cycleOccurrence - right.cycleOccurrence,
  );
  return { ok: true, occurrences, distinctCrewCount: usedCrews.size };
}

/**
 * Same feasibility as `planAllocations`, with fewer different crews where possible. The first crew
 * a greedy plan picks may be free only on some dates, so each crew it used is tried as the lead.
 */
export function planWithFewestCrews(input: AllocationPlannerInput): AllocationPlanResult {
  let best = planAllocations(input);
  if (!best.ok || best.distinctCrewCount === 1) return best;
  const leads = [...new Set(best.occurrences.map((occurrence) => occurrence.crewId))].sort().slice(0, MAX_LEAD_CREWS);
  for (const lead of leads) {
    const plan = planAllocations({ ...input, preferredCrewIds: [lead] });
    if (plan.ok && plan.distinctCrewCount < best.distinctCrewCount) best = plan;
    if (best.distinctCrewCount === 1) break;
  }
  return best;
}

/**
 * Proof for workforce-based supply, where minutes may be left while a commercial ceiling or
 * the number of members refuses the visit: a service needs as many distinct dates as it has
 * occurrences, and a date counts only if one visit fits on it before anything is planned.
 */
function fitsOnTooFewDates(input: AllocationPlannerInput, cycle: BillingCycleDemand, serviceId: string): boolean {
  if (input.isProbe || !input.buckets.some((bucket) => bucket.laneId !== undefined)) return false;
  const service = cycle.services.find((item) => item.serviceId === serviceId)!;
  let dates = 0;
  for (const date of serviceDates(service, cycle)) {
    const probe = planAllocations({
      ...input,
      isProbe: true,
      buckets: input.buckets.filter((bucket) => bucket.date === date),
      recurrence: { ...input.recurrence, cycles: [{ ...cycle, eligibleDates: [date], services: [{ ...service, eligibleDates: [date], occurrences: 1 }] }] },
    });
    if (probe.ok) dates += 1;
    if (dates >= service.occurrences) return false;
  }
  return true;
}

/**
 * CAPACITY_UNAVAILABLE only with proof that the cycle's eligible supply is below its
 * demand; CAPACITY_HORIZON_INSUFFICIENT when published inventory ends before the
 * cycle; otherwise the bounded search failed although minutes exist.
 */
function classifyFailure(input: AllocationPlannerInput, billingCycle: number, serviceId: string): AllocationPlanResult {
  const cycle = input.recurrence.cycles.find((item) => item.billingCycle === billingCycle)!;
  const eligible = new Set(cycle.eligibleDates);
  const availableMinutes = input.buckets
    .filter((bucket) => eligible.has(bucket.date) && sellableFor(bucket, input.offeringId, input.visitWindow))
    .reduce((sum, bucket) => sum + bucket.availableMinutes, 0);
  const details = { billingCycle, serviceId, requiredMinutes: cycle.crewMinutes, availableMinutes };
  const lastCycleDay = cycle.eligibleDates[cycle.eligibleDates.length - 1] ?? cycle.startDate;
  if (!input.coverageThrough || input.coverageThrough < lastCycleDay) {
    return {
      ok: false,
      code: CAPACITY_ERROR.CAPACITY_HORIZON_INSUFFICIENT,
      message: `Published inventory does not cover billing cycle ${billingCycle}`,
      details,
    };
  }
  if (availableMinutes < cycle.crewMinutes) {
    return {
      ok: false,
      code: CAPACITY_ERROR.CAPACITY_UNAVAILABLE,
      message: `Billing cycle ${billingCycle} needs ${cycle.crewMinutes} crew minutes; ${availableMinutes} are available`,
      details,
    };
  }
  if (fitsOnTooFewDates(input, cycle, serviceId)) {
    return {
      ok: false,
      code: CAPACITY_ERROR.CAPACITY_UNAVAILABLE,
      message: `Billing cycle ${billingCycle} has too few dates on which a visit for service ${serviceId} fits`,
      details,
    };
  }
  return {
    ok: false,
    code: CAPACITY_ERROR.ALLOCATION_SEARCH_EXHAUSTED,
    message: `No feasible placement for service ${serviceId} in billing cycle ${billingCycle}`,
    details,
  };
}
