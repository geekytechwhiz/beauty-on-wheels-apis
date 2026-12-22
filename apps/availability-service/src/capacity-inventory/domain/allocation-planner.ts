import { clockMinutes } from '@api-hub/event-platform';

import { BUCKET_STATUS } from './constants';
import { bucketKey, type CapacityBucket } from './capacity-bucket';
import type { RecurrencePlan } from './recurrence';
import { CAPACITY_ERROR, type CapacityErrorCode } from './reservation-errors';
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
}

export interface PlannedOccurrence {
  billingCycle: number;
  cycleOccurrence: number;
  serviceId: string;
  durationMinutes: number;
  serviceDate: string;
  crewId: string;
  parts: BucketAllocation[];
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
    left.crewId === right.crewId &&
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
 * Occurrences of a service are spread evenly over the cycle's preferred dates, with
 * the nearest alternative date when the ideal one is full; at most one occurrence
 * of the same service per date. Longer services are placed first. Crews already
 * used by the plan are preferred, then the tightest fit.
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
      left.bucket.crewId === right.bucket.crewId
        ? clockMinutes(left.bucket.localStartTime) - clockMinutes(right.bucket.localStartTime)
        : left.bucket.crewId < right.bucket.crewId
          ? -1
          : 1,
    );
  }

  const usedCrews = new Set<string>();
  const occurrences: PlannedOccurrence[] = [];

  const usableInWindow = (working: WorkingBucket) =>
    working.available > 0 && sellableFor(working.bucket, input.offeringId, input.visitWindow);

  function placeOn(date: string, duration: number): { crewId: string; parts: BucketAllocation[]; apply: () => void } | null {
    const list = byDate.get(date) ?? [];
    const singles = list
      .filter((working) => usableInWindow(working) && working.available >= duration)
      .sort((left, right) => {
        const leftUsed = usedCrews.has(left.bucket.crewId) ? 0 : 1;
        const rightUsed = usedCrews.has(right.bucket.crewId) ? 0 : 1;
        if (leftUsed !== rightUsed) return leftUsed - rightUsed;
        if (left.available !== right.available) return left.available - right.available;
        return bucketKey(left.bucket) < bucketKey(right.bucket) ? -1 : 1;
      });
    if (singles.length > 0) {
      const chosen = singles[0];
      return {
        crewId: chosen.bucket.crewId,
        parts: [part(chosen, duration, false)],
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
      const leftUsed = usedCrews.has(left[0].bucket.crewId) ? 0 : 1;
      const rightUsed = usedCrews.has(right[0].bucket.crewId) ? 0 : 1;
      if (leftUsed !== rightUsed) return leftUsed - rightUsed;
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
      parts: chain.map((working, index) => part(working, takes[index], index < chain.length - 1)),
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
    const dates = cycle.eligibleDates;
    for (const service of services) {
      const usedDates = new Set<string>();
      for (let occurrence = 0; occurrence < service.occurrences; occurrence += 1) {
        const ideal = Math.floor(((occurrence + 0.5) * dates.length) / service.occurrences);
        const order = dates
          .map((date, index) => ({ date, index }))
          .filter((candidate) => !usedDates.has(candidate.date))
          .sort((left, right) => Math.abs(left.index - ideal) - Math.abs(right.index - ideal) || left.index - right.index);
        let placed = false;
        for (const candidate of order) {
          const placement = placeOn(candidate.date, service.durationMinutes);
          if (!placement) continue;
          placement.apply();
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
  return {
    ok: false,
    code: CAPACITY_ERROR.ALLOCATION_SEARCH_EXHAUSTED,
    message: `No feasible placement for service ${serviceId} in billing cycle ${billingCycle}`,
    details,
  };
}
