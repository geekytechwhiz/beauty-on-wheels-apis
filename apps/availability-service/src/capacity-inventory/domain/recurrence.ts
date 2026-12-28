import { ENTITLEMENT_POLICY, recursOn, SERVICE_WEEKDAYS, type ServiceRecurrence, type ServiceWeekday } from '@api-hub/event-platform';

import { addCalendarMonths, addDays, daysBetweenInclusive } from './calendar';
import { BILLING_PERIOD, type BillingPeriod } from './reservation-constants';
import { CAPACITY_ERROR, capacityError } from './reservation-errors';

export interface RecurrenceService {
  serviceId: string;
  name: string;
  visitsPerPeriod: number;
  durationMinutes: number;
  /** Workers who must be present at the same time. Absent = 1. */
  requiredWorkers?: number;
  /** Admin rule for this service. Absent = `visitsPerPeriod` visits per cycle on any preferred day. */
  recurrence?: ServiceRecurrence;
}

export interface ServiceDemand extends RecurrenceService {
  occurrences: number;
  /** Dates this service may use when its rule narrows them; absent = every eligible date of the cycle. */
  eligibleDates?: string[];
}

/** Dates of a cycle on which one service may be placed. */
export function serviceDates(service: Pick<ServiceDemand, 'eligibleDates'>, cycle: Pick<BillingCycleDemand, 'eligibleDates'>): string[] {
  return service.eligibleDates ?? cycle.eligibleDates;
}

export interface RecurrenceInput {
  billingPeriod: string;
  autoRenew: boolean;
  planningStartDate: string;
  /** Pool-local civil date "today". */
  today: string;
  maxFutureStartDays: number;
  horizonMonths: number;
  services: readonly RecurrenceService[];
  preferredDays: readonly string[];
}

export interface BillingCycleDemand {
  billingCycle: number;
  startDate: string;
  endDateExclusive: string;
  /** Every date in the cycle that at least one service may use, ascending. */
  eligibleDates: string[];
  services: ServiceDemand[];
  crewMinutes: number;
}

export interface RecurrencePlan {
  billingPeriod: BillingPeriod;
  planningStartDate: string;
  planningEndDateExclusive: string;
  cycles: BillingCycleDemand[];
  /** Days between the last complete cycle and the inventory horizon that are not planned. */
  unplannedTrailingDays: number;
  totalServiceOccurrences: number;
  totalCrewMinutes: number;
}

/** ISO weekday (0 = Sunday) for each accepted spelling in Catalog and Vendor data. */
const WEEKDAY: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

export function parsePreferredWeekdays(days: readonly string[]): Set<number> {
  const result = new Set<number>();
  for (const day of days) {
    const normalized = day.trim().toUpperCase();
    const key = normalized.slice(0, 3);
    const full = { SUN: 'SUNDAY', MON: 'MONDAY', TUE: 'TUESDAY', WED: 'WEDNESDAY', THU: 'THURSDAY', FRI: 'FRIDAY', SAT: 'SATURDAY' }[key];
    if (WEEKDAY[key] === undefined || (normalized !== key && normalized !== full)) {
      throw capacityError(CAPACITY_ERROR.VISIT_WINDOW_NOT_SUPPORTED, `Unknown preferred day "${day}"`);
    }
    result.add(WEEKDAY[key]);
  }
  if (result.size === 0) throw capacityError(CAPACITY_ERROR.VISIT_WINDOW_NOT_SUPPORTED, 'Visit window has no preferred days');
  return result;
}

export function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00.000Z`).getUTCDay();
}

/** Weekdays of a rule: the package's own, or the ones chosen inside the visit window. */
function ruleDays(service: RecurrenceService, chosen: ReadonlySet<number>): Set<ServiceWeekday> {
  const rule = service.recurrence!;
  const days = rule.daysOfWeek ?? SERVICE_WEEKDAYS.filter((day) => chosen.has(WEEKDAY[day]));
  if (days.length !== rule.visitsPerWeek) {
    throw capacityError(
      CAPACITY_ERROR.VISIT_WINDOW_NOT_SUPPORTED,
      `Service ${service.serviceId} needs exactly ${rule.visitsPerWeek} service day(s) a week; ${days.length} are selected`,
      { requiredDays: rule.visitsPerWeek },
    );
  }
  return new Set(days);
}

/**
 * Day selections to try when the customer has not chosen yet, most evenly spread first.
 * One entry, the offered days, when no service leaves the choice to the customer.
 */
export function serviceDayOptions(services: readonly RecurrenceService[], offered: readonly string[]): string[][] {
  const count = services.find((service) => service.recurrence && !service.recurrence.daysOfWeek)?.recurrence?.visitsPerWeek;
  if (count === undefined) return [[...offered]];
  const weekdays = parsePreferredWeekdays(offered);
  const days = SERVICE_WEEKDAYS.filter((day) => weekdays.has(WEEKDAY[day]));
  const options: ServiceWeekday[][] = [];
  const pick = (from: number, chosen: ServiceWeekday[]) => {
    if (chosen.length === count) options.push(chosen);
    else for (let index = from; index < days.length; index += 1) pick(index + 1, [...chosen, days[index]]);
  };
  pick(0, []);
  const smallestGap = (option: readonly ServiceWeekday[]) => {
    const at = option.map((day) => SERVICE_WEEKDAYS.indexOf(day));
    return Math.min(...at.map((value, index) => (index + 1 < at.length ? at[index + 1] - value : at[0] + 7 - value)));
  };
  // Stable sort: equally spread selections keep calendar order.
  return options.sort((left, right) => smallestGap(right) - smallestGap(left));
}

function billingPeriodOf(raw: string): BillingPeriod {
  const known = Object.values(BILLING_PERIOD) as string[];
  if (!known.includes(raw)) {
    throw capacityError(CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION, `Billing period "${raw}" is not supported`);
  }
  return raw as BillingPeriod;
}

/** [start, endExclusive) of cycle `index` anchored at the plan start (month ends clamp). */
export function cycleBounds(period: BillingPeriod, start: string, index: number): { startDate: string; endDateExclusive: string } {
  if (period === BILLING_PERIOD.WEEKLY) {
    return { startDate: addDays(start, 7 * index), endDateExclusive: addDays(start, 7 * (index + 1)) };
  }
  return { startDate: addCalendarMonths(start, index), endDateExclusive: addCalendarMonths(start, index + 1) };
}

function cycleDemand(
  billingCycle: number,
  bounds: { startDate: string; endDateExclusive: string },
  requested: readonly RecurrenceService[],
  weekdays: ReadonlySet<number>,
  anchorDate: string,
): BillingCycleDemand {
  const dates: string[] = [];
  for (let date = bounds.startDate; date < bounds.endDateExclusive; date = addDays(date, 1)) dates.push(date);
  const preferred = dates.filter((date) => weekdays.has(weekdayOf(date)));
  const services = requested.map((service): ServiceDemand => {
    const rule = service.recurrence;
    if (!rule) return { ...service, occurrences: service.visitsPerPeriod };
    const days = ruleDays(service, weekdays);
    const due = dates.filter((date) => recursOn(rule, days, anchorDate, date));
    const everyOccurrence = rule.entitlementPolicy === ENTITLEMENT_POLICY.EVERY_OCCURRENCE;
    return { ...service, eligibleDates: due, occurrences: everyOccurrence ? due.length : service.visitsPerPeriod };
  });
  const used = new Set(services.flatMap((service) => service.eligibleDates ?? preferred));
  const eligibleDates = dates.filter((date) => used.has(date));
  return {
    billingCycle,
    ...bounds,
    eligibleDates,
    services,
    crewMinutes: services.reduce((sum, service) => sum + service.occurrences * service.durationMinutes, 0),
  };
}

function assertCycleFeasible(cycle: BillingCycleDemand): void {
  for (const service of cycle.services) {
    const available = serviceDates(service, cycle).length;
    if (service.occurrences > available || service.occurrences === 0) {
      throw capacityError(
        CAPACITY_ERROR.RECURRENCE_INFEASIBLE,
        `Service ${service.serviceId} needs ${service.occurrences} visits but billing cycle ${cycle.billingCycle} has ${available} preferred days`,
        { billingCycle: cycle.billingCycle, required: service.occurrences, eligibleDays: available },
      );
    }
  }
}

/** One later cycle of an existing plan, on the plan's original start date so month-end clamping never drifts. */
export function planLaterCycle(input: {
  billingPeriod: BillingPeriod;
  anchorDate: string;
  billingCycle: number;
  services: readonly RecurrenceService[];
  preferredDays: readonly string[];
}): RecurrencePlan {
  const bounds = cycleBounds(input.billingPeriod, input.anchorDate, input.billingCycle - 1);
  const cycle = cycleDemand(input.billingCycle, bounds, input.services, parsePreferredWeekdays(input.preferredDays), input.anchorDate);
  assertCycleFeasible(cycle);
  return {
    billingPeriod: input.billingPeriod,
    planningStartDate: bounds.startDate,
    planningEndDateExclusive: bounds.endDateExclusive,
    cycles: [cycle],
    unplannedTrailingDays: 0,
    totalServiceOccurrences: cycle.services.reduce((sum, service) => sum + service.occurrences, 0),
    totalCrewMinutes: cycle.crewMinutes,
  };
}

/**
 * Billing cycles and per-cycle service demand for one plan.
 *
 * - Durations, entitlements and recurrence rules come only from the Catalog revision (or the plan's snapshot of it).
 * - A service without a rule gets `visitsPerPeriod` visits per cycle. A rule with `everyOccurrence` gets every date
 *   it produces in the cycle, so the count follows the calendar. Rule weeks are counted from the plan's first day.
 * - Auto-renew plans reserve every complete billing cycle that starts and ends
 *   inside the six-calendar-month inventory horizon (anchored at the start date).
 *   A weekly plan's trailing partial cycle is not planned; it is reported as
 *   `unplannedTrailingDays` until a product rule decides how to treat it.
 * - Non-auto-renew plans reserve exactly one billing cycle.
 * - Yearly and one-time packages cannot be planned yet (beyond the horizon /
 *   no validity contract) and are rejected explicitly rather than approximated.
 */
export function planRecurrence(input: RecurrenceInput): RecurrencePlan {
  const period = billingPeriodOf(input.billingPeriod);
  if (period === BILLING_PERIOD.YEARLY) {
    throw capacityError(
      CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION,
      'Yearly packages exceed the six-month inventory horizon and cannot be reserved yet',
    );
  }
  if (period === BILLING_PERIOD.ONE_TIME) {
    throw capacityError(
      CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION,
      'One-time packages have no validity period in the Catalog contract and cannot be reserved yet',
    );
  }
  const latestStart = addDays(input.today, input.maxFutureStartDays);
  if (input.planningStartDate < input.today || input.planningStartDate > latestStart) {
    throw capacityError(
      CAPACITY_ERROR.START_DATE_NOT_PERMITTED,
      `Start date must be between ${input.today} and ${latestStart}`,
      { earliest: input.today, latest: latestStart },
    );
  }
  if (input.services.length === 0) {
    throw capacityError(CAPACITY_ERROR.SERVICE_DURATION_NOT_CONFIGURED, 'Package has no included services');
  }
  for (const service of input.services) {
    if (!Number.isInteger(service.durationMinutes) || service.durationMinutes <= 0) {
      throw capacityError(CAPACITY_ERROR.SERVICE_DURATION_NOT_CONFIGURED, `Service ${service.serviceId} has no duration`);
    }
    if (!Number.isInteger(service.visitsPerPeriod) || service.visitsPerPeriod <= 0) {
      throw capacityError(CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION, `Service ${service.serviceId} has no entitlement`);
    }
    if (service.requiredWorkers !== undefined && (!Number.isInteger(service.requiredWorkers) || service.requiredWorkers < 1)) {
      throw capacityError(CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION, `Service ${service.serviceId} has an invalid worker count`);
    }
  }
  const weekdays = parsePreferredWeekdays(input.preferredDays);

  const horizonEndExclusive = addCalendarMonths(input.planningStartDate, input.horizonMonths);
  const cycles: BillingCycleDemand[] = [];
  for (let index = 0; ; index += 1) {
    const bounds = cycleBounds(period, input.planningStartDate, index);
    if (bounds.endDateExclusive > horizonEndExclusive) break;
    cycles.push(cycleDemand(index + 1, bounds, input.services, weekdays, input.planningStartDate));
    if (!input.autoRenew) break;
  }
  if (cycles.length === 0) {
    throw capacityError(CAPACITY_ERROR.CAPACITY_HORIZON_INSUFFICIENT, 'No complete billing cycle fits in the inventory horizon');
  }
  cycles.forEach(assertCycleFeasible);
  const planningEndDateExclusive = cycles[cycles.length - 1].endDateExclusive;
  const unplannedTrailingDays =
    input.autoRenew && planningEndDateExclusive < horizonEndExclusive
      ? daysBetweenInclusive(planningEndDateExclusive, horizonEndExclusive) - 1
      : 0;
  return {
    billingPeriod: period,
    planningStartDate: input.planningStartDate,
    planningEndDateExclusive,
    cycles,
    unplannedTrailingDays,
    totalServiceOccurrences: cycles.reduce((sum, cycle) => sum + cycle.services.reduce((n, s) => n + s.occurrences, 0), 0),
    totalCrewMinutes: cycles.reduce((sum, cycle) => sum + cycle.crewMinutes, 0),
  };
}
