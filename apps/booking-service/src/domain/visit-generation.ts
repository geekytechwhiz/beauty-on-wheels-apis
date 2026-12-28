import { createHash } from 'crypto';

import { CAPACITY_ALLOCATION_STATUS, type CapacityManifestWithLines, type CapacityReservationAllocation } from '@api-hub/event-platform';

import { CAPACITY_ENGINE, type VisitGenerationConfig } from '../configs/capacity-v2.config';
import type { CustomerPlanRecord, PlanCoverage, VisitDay } from '../types/customer-plan.types';
import {
  PACKAGE_VISIT_STATUS,
  VISIT_ASSIGNMENT_STATUS,
  type PackageVisitProgress,
  type PackageVisitRecord,
} from '../types/package-visit.types';
import { VISIT_ENTITLEMENT_STATUS } from '../types/plan-checkout.types';
import type { PlanBillingCycle } from '../types/plan-renewal.types';
import { VISIT_GENERATION_STRATEGY, type PlanScheduleRecord, type PlanScheduleRevisionRecord, type PlanScheduleTerms } from '../types/plan-schedule.types';
import { allocatedVisit, CAPACITY_ALLOCATION_ACTOR, deterministicVisitId } from './manifest-visits';
import { computeVisitProgress, withoutCrewAssignment } from './package-visit';
import { lastPaidCycle, planTimezone, startOfDayIso } from './plan-renewal';
import { entitledVisits } from './v2-visit-rules';
import { addCalendarDays, calendarDateInTimeZone } from './vendor-package-visits';

const OPEN_STATUSES: ReadonlySet<string> = new Set([
  PACKAGE_VISIT_STATUS.SCHEDULED,
  PACKAGE_VISIT_STATUS.UNSCHEDULED,
  PACKAGE_VISIT_STATUS.BLOCKED,
]);

/** A plan is looked at at least this often, so anything a lost message or a crash left behind is repaired. */
const RECONCILE_EVERY_DAYS = 7;

export function isRolling(plan: Pick<CustomerPlanRecord, 'generationStrategy'>): boolean {
  return plan.generationStrategy === VISIT_GENERATION_STRATEGY.ROLLING_GENERATION_V2;
}

/** Decided once, when the plan is activated, and stored on it. */
export function rollingForNewPlan(config: VisitGenerationConfig, communityId: string | undefined): boolean {
  return config.strategy === VISIT_GENERATION_STRATEGY.ROLLING_GENERATION_V2
    && (config.communities.length === 0 || (communityId !== undefined && config.communities.includes(communityId)));
}

/** Last day, inclusive, of [today, today + horizonDays). */
export function generationThrough(today: string, horizonDays: number): string {
  return addCalendarDays(today, horizonDays - 1);
}

/** One reserved wash. Availability's allocation is the only truth about its day and crew. */
export interface PlanOccurrence {
  allocation: CapacityReservationAllocation;
  visitId: string;
  /** 1-based position among all washes of the same service. */
  sequence: number;
  active: boolean;
}

export function occurrencesOf(planId: string, allocations: readonly CapacityReservationAllocation[]): PlanOccurrence[] {
  const sequence = new Map<string, number>();
  return allocations
    // A wash that needs more than one block has several parts; the first one carries its crew and day.
    .filter((allocation) => allocation.part === 0)
    .sort((left, right) => left.ordinal - right.ordinal)
    .map((allocation) => {
      const position = (sequence.get(allocation.serviceId) ?? 0) + 1;
      sequence.set(allocation.serviceId, position);
      return {
        allocation,
        visitId: deterministicVisitId(planId, allocation.occurrenceId, allocation.serviceDate),
        sequence: position,
        active: allocation.status === CAPACITY_ALLOCATION_STATUS.CONFIRMED || allocation.status === CAPACITY_ALLOCATION_STATUS.RENEWAL_RESERVED,
      };
    });
}

export interface GenerationWork {
  create: PackageVisitRecord[];
  update: Array<{ next: PackageVisitRecord; expectedVersion: number }>;
  /** Days that had already passed when their visit was created. */
  late: PackageVisitRecord[];
  /** Stored visits that contradict the reservation. Never repaired automatically. */
  mismatched: PackageVisitRecord[];
  /** Visits whose capacity is gone but which are being moved right now; looked at again shortly. */
  waiting: number;
  /** Earliest reserved day after the horizon, if any. */
  nextDate?: string;
}

/**
 * Compares what is reserved with what is stored and lists the writes that make them agree.
 * Pure and repeatable: applying its result and asking again yields nothing to do.
 */
export function planGeneration(input: {
  plan: CustomerPlanRecord;
  schedule: PlanScheduleRecord;
  occurrences: readonly PlanOccurrence[];
  visits: readonly PackageVisitRecord[];
  reservationId: string;
  today: string;
  through: string;
  now: string;
}): GenerationWork {
  const { plan, schedule, occurrences, visits, now } = input;
  const paid = plan.paidBillingCycles ?? [1];
  const work: GenerationWork = { create: [], update: [], late: [], mismatched: [], waiting: 0 };
  if (plan.cancellation) {
    for (const visit of visits.filter((item) => endedByCancellation(item, plan.cancellation!.effectiveDate))) {
      if (visit.pendingTransfer) work.waiting += 1;
      else work.update.push({ next: releasedVisit(visit, now, 'planCancelled'), expectedVersion: visit.version });
    }
    return work;
  }
  // The occurrence identity survives a new day, a new crew and a new schedule version; nothing else does.
  const stored = new Map(visits.filter((visit) => visit.occurrenceId).map((visit) => [visit.occurrenceId!, visit]));
  const known = new Set(occurrences.map((item) => item.allocation.occurrenceId));
  const services = new Map(schedule.services.map((service) => [service.serviceId, service]));

  for (const occurrence of occurrences) {
    const { allocation } = occurrence;
    const visit = stored.get(allocation.occurrenceId);
    if (!visit) {
      if (!occurrence.active) continue;
      if (allocation.date > input.through) {
        if (!work.nextDate || allocation.date < work.nextDate) work.nextDate = allocation.date;
        continue;
      }
      const service = services.get(allocation.serviceId);
      const created = allocatedVisit({
        plan,
        vendorId: schedule.vendorId,
        serviceName: service?.name ?? allocation.serviceId,
        sequence: occurrence.sequence,
        durationMinutes: service?.durationMinutes ?? allocation.crewMinutes,
        requiredWorkers: service?.requiredWorkers,
        allocation,
        manifestId: plan.capacityManifestId,
        reservationId: input.reservationId,
        paidBillingCycles: paid,
        schedule: { scheduleId: schedule.scheduleId, version: schedule.version },
        now,
      });
      work.create.push(created);
      if (allocation.date < input.today) work.late.push(created);
      continue;
    }
    if (!OPEN_STATUSES.has(visit.status)) continue;
    if (visit.pendingTransfer) {
      if (!occurrence.active) work.waiting += 1;
      continue;
    }
    if (!occurrence.active) {
      work.update.push({ next: releasedVisit(visit, now, 'scheduleReleased'), expectedVersion: visit.version });
    } else if (visit.scheduleStartDate !== allocation.date) {
      // Only Booking moves a visit to another day, so this has no known cause to repair from.
      work.mismatched.push(visit);
    } else {
      const next = {
        // Availability moves capacity to another crew when supply is withdrawn; the visit follows it.
        ...(visit.allocatedCrewId === allocation.crewId ? visit : onCrew(visit, allocation.crewId, now)),
        ...(visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.RENEWAL_RESERVED && paid.includes(allocation.billingCycle)
          ? { entitlementStatus: VISIT_ENTITLEMENT_STATUS.PAID }
          : {}),
      };
      if (next.allocatedCrewId !== visit.allocatedCrewId || next.entitlementStatus !== visit.entitlementStatus) {
        work.update.push({ next: { ...next, updatedAt: now, version: visit.version + 1 }, expectedVersion: visit.version });
      }
    }
  }
  work.mismatched.push(...visits.filter((visit) => OPEN_STATUSES.has(visit.status) && (!visit.occurrenceId || !known.has(visit.occurrenceId))));
  return work;
}

function onCrew(visit: PackageVisitRecord, crewId: string, now: string): PackageVisitRecord {
  return {
    ...withoutCrewAssignment(visit),
    allocatedCrewId: crewId,
    crewAssignment: { crewId, assignedAt: now, assignedBy: CAPACITY_ALLOCATION_ACTOR },
    assignmentStatus: VISIT_ASSIGNMENT_STATUS.ASSIGNED,
  };
}

/** Cancels a visit whose capacity is given back. The row stays, so it can never be created again. */
export function releasedVisit(visit: PackageVisitRecord, now: string, reason: string): PackageVisitRecord {
  return {
    ...withoutCrewAssignment(visit),
    entitlementStatus: VISIT_ENTITLEMENT_STATUS.RELEASED,
    status: PACKAGE_VISIT_STATUS.CANCELLED,
    cancelledAt: now,
    cancelledBy: 'system',
    cancelReason: reason,
    updatedAt: now,
    version: visit.version + 1,
  };
}

/** Open visits a cancellation ends: everything from its effective day that nobody has started. */
export function endedByCancellation(visit: PackageVisitRecord, effectiveDate: string): boolean {
  return OPEN_STATUSES.has(visit.status) && visitDay(visit) >= effectiveDate;
}

export function visitDay(visit: Pick<PackageVisitRecord, 'scheduleStartDate' | 'serviceDate'>): string {
  return visit.scheduleStartDate ?? visit.serviceDate ?? '9999-12-31';
}

// --- Cursor -----------------------------------------------------------------

/** Spreads plans over the first hours of the day, the same way every day. */
function spreadMs(planId: string, spreadMinutes: number): number {
  if (spreadMinutes === 0) return 0;
  return (parseInt(createHash('sha256').update(`spread|${planId}`).digest('hex').slice(0, 8), 16) % spreadMinutes) * 60_000;
}

export function dueShard(planId: string, shards: number): number {
  return parseInt(createHash('sha256').update(`shard|${planId}`).digest('hex').slice(0, 8), 16) % shards;
}

/**
 * When the plan must be looked at next: on the day its next wash enters the horizon, and at least weekly.
 * Undefined once every reserved wash exists and the plan will not get more.
 */
export function nextGenerationAt(input: {
  plan: Pick<CustomerPlanRecord, 'planId' | 'autoRenew' | 'status'>;
  nextDate?: string;
  today: string;
  timezone: string;
  config: Pick<VisitGenerationConfig, 'horizonDays' | 'spreadMinutes'>;
}): string | undefined {
  const { plan, nextDate, today, config } = input;
  if (!nextDate && (!plan.autoRenew || plan.status === 'CANCELLED')) return undefined;
  const reconcile = addCalendarDays(today, RECONCILE_EVERY_DAYS);
  const enters = nextDate ? addCalendarDays(nextDate, 1 - config.horizonDays) : reconcile;
  const day = enters < reconcile ? enters : reconcile;
  return new Date(Date.parse(startOfDayIso(day, input.timezone)) + spreadMs(plan.planId, config.spreadMinutes)).toISOString();
}

// --- Terms --------------------------------------------------------------------

export function scheduleIdFor(planId: string): string {
  return `SCH-${planId}`;
}

/** The rules the customer bought, copied from the plan's own snapshot and never from today's package. */
export function termsOf(plan: CustomerPlanRecord): PlanScheduleTerms {
  return {
    preferredDays: [...(plan.visitWindow.preferredDays ?? [])],
    visitWindowId: plan.visitWindowId,
    ...(plan.pricingSnapshot.packageVersion === undefined ? {} : { packageVersion: plan.pricingSnapshot.packageVersion }),
    services: (plan.includedServices ?? []).map((service) => ({
      serviceId: service.serviceKey ?? service.name,
      name: service.name,
      durationMinutes: service.durationMinutes,
      ...(service.requiredWorkers === undefined ? {} : { requiredWorkers: service.requiredWorkers }),
      visitsPerPeriod: service.visitsPerPeriod,
      ...(service.recurrence === undefined ? {} : { recurrence: service.recurrence }),
    })),
  };
}

/** What was sold per visit; the manifest knows vehicle-specific durations the package card does not. */
export function termsFromManifest(plan: CustomerPlanRecord, manifest: CapacityManifestWithLines['manifest']): PlanScheduleTerms {
  const terms = termsOf(plan);
  if (manifest.visitWindow.preferredDays.length > 0) terms.preferredDays = manifest.visitWindow.preferredDays as VisitDay[];
  if (!manifest.services?.length) return terms;
  const names = new Map(terms.services.map((service) => [service.serviceId, service.name]));
  return {
    ...terms,
    services: manifest.services.map((service) => ({ ...service, name: names.get(service.serviceId) ?? service.name })),
  };
}

export function revisionOf(schedule: PlanScheduleRecord, reason: PlanScheduleRevisionRecord['reason'], now: string): PlanScheduleRevisionRecord {
  return {
    scheduleId: schedule.scheduleId,
    planId: schedule.planId,
    version: schedule.version,
    effectiveFromDate: schedule.effectiveFromDate,
    preferredDays: schedule.preferredDays,
    visitWindowId: schedule.visitWindowId,
    ...(schedule.packageVersion === undefined ? {} : { packageVersion: schedule.packageVersion }),
    services: schedule.services,
    reason,
    createdAt: now,
  };
}

/** Reserved visits per service of each cycle, from manifest lines or active allocations. */
export function visitsByCycle(items: ReadonlyArray<{ billingCycle: number; serviceId: string }>): Map<number, Record<string, number>> {
  const cycles = new Map<number, Record<string, number>>();
  for (const { billingCycle, serviceId } of items) {
    const counts = cycles.get(billingCycle) ?? {};
    counts[serviceId] = (counts[serviceId] ?? 0) + 1;
    cycles.set(billingCycle, counts);
  }
  return cycles;
}

export function withVisitCounts(cycles: readonly PlanBillingCycle[], counts: Map<number, Record<string, number>>): PlanBillingCycle[] {
  return cycles.map((cycle) => ({ ...cycle, visitsByService: counts.get(cycle.billingCycle) ?? {} }));
}

// --- Customer view --------------------------------------------------------------

/**
 * Progress over everything the customer has paid for. On a rolling plan the later washes of a paid
 * cycle have no record yet; they still count as scheduled, or the customer would see fewer than they bought.
 */
export function planProgress(
  plan: Pick<CustomerPlanRecord, 'generationStrategy' | 'status' | 'billingCycles' | 'paidBillingCycles'>,
  visits: readonly PackageVisitRecord[],
): PackageVisitProgress {
  const entitled = entitledVisits([...visits]);
  const progress = computeVisitProgress(entitled);
  if (!isRolling(plan) || plan.status === 'CANCELLED') return progress;
  const paid = new Set(plan.paidBillingCycles ?? [1]);
  const bought = new Map<string, number>();
  for (const cycle of plan.billingCycles ?? []) {
    if (!paid.has(cycle.billingCycle)) continue;
    for (const [serviceId, count] of Object.entries(cycle.visitsByService ?? {})) bought.set(serviceId, (bought.get(serviceId) ?? 0) + count);
  }
  const byService = new Map(progress.byService?.map((entry) => [entry.serviceId, { ...entry }]));
  let later = 0;
  for (const [serviceId, count] of bought) {
    const missing = Math.max(0, count - entitled.filter((visit) => visit.serviceId === serviceId).length);
    if (missing === 0) continue;
    later += missing;
    const entry = byService.get(serviceId) ?? { serviceId, total: 0, remaining: 0, completed: 0 };
    byService.set(serviceId, { ...entry, total: entry.total + missing, remaining: entry.remaining + missing });
  }
  if (later === 0) return progress;
  return {
    ...progress,
    totalVisits: progress.totalVisits + later,
    remainingVisits: progress.remainingVisits + later,
    scheduledVisits: progress.scheduledVisits + later,
    byService: [...byService.values()],
    scheduleState: progress.scheduleState === 'NONE' ? 'COMPLETE' : progress.scheduleState,
  };
}

/** The progress fields stored on a plan. */
export function progressFields(progress: PackageVisitProgress): Pick<CustomerPlanRecord, 'remainingVisits' | 'scheduleState' | 'visitProgress'> {
  return {
    remainingVisits: progress.remainingVisits,
    scheduleState: progress.scheduleState,
    visitProgress: {
      totalVisits: progress.totalVisits,
      remainingVisits: progress.remainingVisits,
      completedVisits: progress.completedVisits,
      cancelledVisits: progress.cancelledVisits,
      missedVisits: progress.missedVisits,
      scheduledVisits: progress.scheduledVisits,
      unscheduledVisits: progress.unscheduledVisits,
      inProgressVisits: progress.inProgressVisits,
      blockedVisits: progress.blockedVisits,
    },
  };
}

/** Undefined for plans without stored cycles (legacy engine, or not paid yet). */
export function coverageOf(plan: CustomerPlanRecord, now: Date): PlanCoverage | undefined {
  const cycles = plan.billingCycles;
  if (plan.capacityEngine !== CAPACITY_ENGINE.V2 || plan.paymentStatus !== 'PAID' || !cycles?.length) return undefined;
  const byNumber = new Map(cycles.map((cycle) => [cycle.billingCycle, cycle]));
  const paidCycle = lastPaidCycle(plan);
  const paidThrough = addCalendarDays((byNumber.get(paidCycle) ?? cycles[0]).endDateExclusive, -1);
  const reservedThrough = addCalendarDays(cycles[cycles.length - 1].endDateExclusive, -1);
  const today = calendarDateInTimeZone(now, planTimezone(plan));
  if (plan.cancellation) {
    const last = addCalendarDays(plan.cancellation.effectiveDate, -1);
    return {
      subscriptionState: 'cancelled',
      startDate: cycles[0].startDate,
      endDate: last,
      paidThroughDate: paidThrough,
      capacityReservedThroughDate: last,
      visitGeneratedThroughDate: last,
      nextBillingDate: null,
    };
  }
  const reserved = plan.autoRenew ? reservedThrough : paidThrough;
  const generated = isRolling(plan) ? plan.visitGeneratedThroughDate ?? reserved : reserved;
  return {
    subscriptionState: plan.autoRenew ? 'renewing' : today > paidThrough ? 'ended' : 'ending',
    startDate: cycles[0].startDate,
    endDate: plan.autoRenew ? null : paidThrough,
    paidThroughDate: paidThrough,
    capacityReservedThroughDate: reserved,
    visitGeneratedThroughDate: generated < reserved ? generated : reserved,
    nextBillingDate: plan.autoRenew ? addCalendarDays(paidThrough, 1) : null,
  };
}
