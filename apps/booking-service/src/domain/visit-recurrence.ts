import { BookingError } from '../errors';
import {
  CustomerPlanRecord,
  PlanBillingPeriod,
  VisitDay,
} from '../types/customer-plan.types';
import {
  OPERATIONS_TIMEZONE,
  addCalendarDays,
  calendarDateInTimeZone,
  inclusiveDayCount,
} from './vendor-package-visits';

/**
 * Legacy-engine visit horizon for auto-renew plans, in calendar months. V2 plans use
 * Availability's CAPACITY_HORIZON_MONTHS through the manifest instead.
 */
export const AUTO_RENEW_VISIT_HORIZON_MONTHS = horizonMonths(process.env.AUTO_RENEW_VISIT_HORIZON_MONTHS);

function horizonMonths(raw: string | undefined): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= 12 ? value : 6;
}

const VISIT_DAY_UTC: Record<VisitDay, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const VISIT_DAYS = new Set<string>(Object.keys(VISIT_DAY_UTC));

/** Civil YYYY-MM-DD plus N calendar months; month ends clamp (31 Jan + 1 = 28 Feb), as in Availability. */
export function addCalendarMonths(isoDate: string, months: number): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  const utc = new Date(Date.UTC(year, month - 1 + months, Math.min(day, lastDay)));
  return utc.toISOString().slice(0, 10);
}

const FULL_DAY_NAMES: Record<string, VisitDay> = {
  SUNDAY: 'SUN',
  MONDAY: 'MON',
  TUESDAY: 'TUE',
  WEDNESDAY: 'WED',
  THURSDAY: 'THU',
  FRIDAY: 'FRI',
  SATURDAY: 'SAT',
};

/** MON and MONDAY are the same day; anything else is undefined and must be refused by the caller. */
export function normalizeVisitDay(value: string): VisitDay | undefined {
  const day = value.trim().toUpperCase();
  return VISIT_DAYS.has(day) ? (day as VisitDay) : FULL_DAY_NAMES[day];
}

/**
 * Inclusive end date for visit materialization.
 * Auto-renew → six calendar months from start (start … start+6M−1d).
 * Otherwise one billing period (or validityDays / entitlement span for oneTime).
 */
export function visitHorizonEndDate(
  startDate: string,
  plan: Pick<CustomerPlanRecord, 'autoRenew' | 'billingPeriod' | 'validityDays' | 'entitlements'>,
): string {
  if (plan.autoRenew === true) {
    return addCalendarDays(addCalendarMonths(startDate, AUTO_RENEW_VISIT_HORIZON_MONTHS), -1);
  }
  const entitlementUnits = plan.entitlements.reduce((sum, entry) => sum + entry.quantity, 0);
  return singlePeriodEndDate(startDate, plan.billingPeriod, plan.validityDays, entitlementUnits);
}

function singlePeriodEndDate(
  startDate: string,
  billingPeriod: PlanBillingPeriod,
  validityDays: number | undefined,
  entitlementUnits: number,
): string {
  switch (billingPeriod) {
    case 'weekly':
      return addCalendarDays(startDate, 6);
    case 'monthly':
      return addCalendarDays(addCalendarMonths(startDate, 1), -1);
    case 'yearly':
      return addCalendarDays(addCalendarMonths(startDate, 12), -1);
    case 'oneTime':
      if (validityDays !== undefined && validityDays >= 1) {
        return addCalendarDays(startDate, validityDays - 1);
      }
      // Worst case: one preferred day per week until each entitlement unit has a date.
      return addCalendarDays(startDate, Math.max(0, Math.max(1, entitlementUnits) * 7 - 1));
    default:
      return addCalendarDays(startDate, 6);
  }
}

/** How many billing periods fit in the inclusive [start, end] horizon. */
export function billingPeriodsInHorizon(
  startDate: string,
  endDate: string,
  billingPeriod: PlanBillingPeriod,
  autoRenew: boolean,
): number {
  if (!autoRenew) return 1;
  const days = inclusiveDayCount(startDate, endDate);
  switch (billingPeriod) {
    case 'weekly':
      return Math.max(1, Math.ceil(days / 7));
    case 'monthly':
      return AUTO_RENEW_VISIT_HORIZON_MONTHS;
    case 'yearly':
      return 1;
    case 'oneTime':
      return 1;
    default:
      return Math.max(1, Math.ceil(days / 7));
  }
}

export function requirePreferredDays(
  days: VisitDay[] | undefined,
): VisitDay[] {
  if (!days || days.length === 0) {
    throw new BookingError(
      'SERVICE_DAYS_REQUIRED',
      'Plan visit window is missing preferredDays; cannot materialize dated visits',
      409,
      'visitWindow.preferredDays',
      false,
    );
  }
  const unique: VisitDay[] = [];
  const seen = new Set<string>();
  for (const day of days) {
    if (!VISIT_DAYS.has(day)) {
      throw new BookingError(
        'SERVICE_DAYS_INVALID',
        `Invalid preferred day ${day}`,
        409,
        'visitWindow.preferredDays',
        false,
      );
    }
    if (seen.has(day)) continue;
    seen.add(day);
    unique.push(day);
  }
  return unique;
}

/**
 * Every civil date in [startDate, endDate] whose weekday is in preferredDays.
 * Weekday uses UTC calendar day so Asia/Kolkata civil dates stay stable.
 */
export function expandPreferredServiceDates(
  startDate: string,
  endDate: string,
  preferredDays: readonly VisitDay[],
): string[] {
  if (endDate < startDate) return [];
  const wanted = new Set(preferredDays.map((day) => VISIT_DAY_UTC[day]));
  const dates: string[] = [];
  const total = inclusiveDayCount(startDate, endDate);
  for (let offset = 0; offset < total; offset += 1) {
    const date = addCalendarDays(startDate, offset);
    const [year, month, day] = date.split('-').map(Number);
    const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (wanted.has(utcDay)) dates.push(date);
  }
  return dates;
}

/** Civil start date for visit expansion in the plan window / ops timezone. */
export function planServiceStartDate(
  nowIso: string,
  timezone: string | undefined,
): string {
  const zone = timezone?.trim() || OPERATIONS_TIMEZONE;
  return calendarDateInTimeZone(new Date(nowIso), zone);
}

/** First day visits may fall on: the customer's requested start, but never a past day. */
export function planningStartDate(
  plan: Pick<CustomerPlanRecord, 'visitWindow' | 'requestedStartDate'>,
  nowIso: string,
): string {
  const today = planServiceStartDate(nowIso, resolvePlanTimezone(plan));
  return plan.requestedStartDate && plan.requestedStartDate > today ? plan.requestedStartDate : today;
}

export function resolvePlanTimezone(
  plan: Pick<CustomerPlanRecord, 'visitWindow'>,
): string {
  return plan.visitWindow.timezone?.trim() || OPERATIONS_TIMEZONE;
}
