import { BookingError } from '../errors';
import type { CustomerPlanRecord, VisitDay } from '../types/customer-plan.types';
import { PACKAGE_VISIT_STATUS, type PackageVisitRecord } from '../types/package-visit.types';
import { planTimezone } from './plan-renewal';
import { visitIndexDate } from './package-visit';
import { isV2Visit } from './v2-visit-rules';
import { addCalendarDays, calendarDateInTimeZone } from './vendor-package-visits';
import { expandPreferredServiceDates } from './visit-recurrence';
import { windowElapsed } from './visit-window';

/**
 * How far ahead a customer may move a wash. Longer than a month on purpose: a weekend package fills
 * every weekend of its month, so its first free day is the weekend after.
 */
export const RESCHEDULE_LOOKAHEAD_DAYS = 45;

const EVERY_DAY: readonly VisitDay[] = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

/** A day the wash can move to. The arrival window stays the one of the plan. */
export interface RescheduleOption {
  date: string;
  startTime?: string;
  endTime?: string;
  timezone: string;
}

/**
 * Package washes are due on a day, within the plan's arrival window. They hold no branch slot, so
 * moving one changes its day and crew only.
 */
export function isWindowVisit(visit: PackageVisitRecord): boolean {
  return !visit.schedule && Boolean(visit.serviceDate) && !isV2Visit(visit)
    && (visit.scheduleEndDate ?? visit.serviceDate) === (visit.scheduleStartDate ?? visit.serviceDate);
}

export function assertWindowVisitMovable(visit: PackageVisitRecord, now: Date): void {
  if (visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED) {
    throw new BookingError('VISIT_NOT_SCHEDULED', 'Only scheduled visits can be rescheduled', 409, 'visitId', false);
  }
  const elapsed = windowElapsed({ now, scheduledDate: visit.serviceDate, snapshot: visit.visitWindowSnapshot });
  if (elapsed === 'elapsed' || (elapsed === 'unknown' && visit.serviceDate! < calendarDateInTimeZone(now))) {
    throw new BookingError('VISIT_WINDOW_ELAPSED', 'The time of this wash has passed', 409, 'visitId', false);
  }
}

/**
 * Days the package offers from tomorrow on, without the days that already hold a wash of the same
 * service. Whether a crew has room is decided by the caller.
 */
export function rescheduleDates(
  plan: CustomerPlanRecord,
  visit: PackageVisitRecord,
  planVisits: readonly PackageVisitRecord[],
  now: Date,
): string[] {
  const offered = plan.offeredServiceDays?.length ? plan.offeredServiceDays : plan.visitWindow.preferredDays ?? [];
  const today = calendarDateInTimeZone(now, planTimezone(plan));
  const taken = new Set(planVisits
    .filter((other) => other.serviceId === visit.serviceId && other.status !== PACKAGE_VISIT_STATUS.CANCELLED)
    .map(visitIndexDate));
  return expandPreferredServiceDates(
    addCalendarDays(today, 1),
    addCalendarDays(today, RESCHEDULE_LOOKAHEAD_DAYS),
    offered.length ? offered : EVERY_DAY,
  ).filter((date) => date !== visit.serviceDate && !taken.has(date));
}

/** The same wash on another day, without a crew. */
export function movedTo(visit: PackageVisitRecord, date: string): PackageVisitRecord {
  return {
    ...visit,
    serviceDate: date,
    ...(visit.scheduleStartDate ? { scheduleStartDate: date } : {}),
    ...(visit.scheduleEndDate ? { scheduleEndDate: date } : {}),
  };
}
