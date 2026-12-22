import { addCalendarMonths, addDays, daysBetweenInclusive } from './calendar';
import { BILLING_PERIOD, type BillingPeriod } from './reservation-constants';
import { CAPACITY_ERROR, capacityError } from './reservation-errors';

export interface RecurrenceService {
  serviceId: string;
  name: string;
  visitsPerPeriod: number;
  durationMinutes: number;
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
  /** Preferred-weekday dates in the cycle, ascending. */
  eligibleDates: string[];
  services: Array<RecurrenceService & { occurrences: number }>;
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

function billingPeriodOf(raw: string): BillingPeriod {
  const known = Object.values(BILLING_PERIOD) as string[];
  if (!known.includes(raw)) {
    throw capacityError(CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION, `Billing period "${raw}" is not supported`);
  }
  return raw as BillingPeriod;
}

/** [start, endExclusive) of cycle `index` anchored at the plan start (month ends clamp). */
function cycleBounds(period: BillingPeriod, start: string, index: number): { startDate: string; endDateExclusive: string } {
  if (period === BILLING_PERIOD.WEEKLY) {
    return { startDate: addDays(start, 7 * index), endDateExclusive: addDays(start, 7 * (index + 1)) };
  }
  return { startDate: addCalendarMonths(start, index), endDateExclusive: addCalendarMonths(start, index + 1) };
}

/**
 * Billing cycles and per-cycle service demand for one plan.
 *
 * - Durations and entitlements come only from the Catalog revision.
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
  }
  const weekdays = parsePreferredWeekdays(input.preferredDays);

  const horizonEndExclusive = addCalendarMonths(input.planningStartDate, input.horizonMonths);
  const cycles: BillingCycleDemand[] = [];
  for (let index = 0; ; index += 1) {
    const bounds = cycleBounds(period, input.planningStartDate, index);
    if (bounds.endDateExclusive > horizonEndExclusive) break;
    const eligibleDates: string[] = [];
    for (let date = bounds.startDate; date < bounds.endDateExclusive; date = addDays(date, 1)) {
      if (weekdays.has(weekdayOf(date))) eligibleDates.push(date);
    }
    const services = input.services.map((service) => ({ ...service, occurrences: service.visitsPerPeriod }));
    cycles.push({
      billingCycle: index + 1,
      ...bounds,
      eligibleDates,
      services,
      crewMinutes: services.reduce((sum, service) => sum + service.occurrences * service.durationMinutes, 0),
    });
    if (!input.autoRenew) break;
  }
  if (cycles.length === 0) {
    throw capacityError(CAPACITY_ERROR.CAPACITY_HORIZON_INSUFFICIENT, 'No complete billing cycle fits in the inventory horizon');
  }
  for (const cycle of cycles) {
    for (const service of cycle.services) {
      if (service.occurrences > cycle.eligibleDates.length) {
        throw capacityError(
          CAPACITY_ERROR.RECURRENCE_INFEASIBLE,
          `Service ${service.serviceId} needs ${service.occurrences} visits but billing cycle ${cycle.billingCycle} has ${cycle.eligibleDates.length} preferred days`,
          { billingCycle: cycle.billingCycle, required: service.occurrences, eligibleDays: cycle.eligibleDates.length },
        );
      }
    }
  }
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
