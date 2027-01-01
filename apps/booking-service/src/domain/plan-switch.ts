import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';
import type { CustomerPlanRecord, PlanSwitchView } from '../types/customer-plan.types';
import { PACKAGE_VISIT_STATUS, type PackageVisitRecord } from '../types/package-visit.types';
import { lastPaidCycle, planTimezone } from './plan-renewal';
import { addCalendarDays, calendarDateInTimeZone } from './vendor-package-visits';
import { planningStartDate, visitHorizonEndDate } from './visit-recurrence';

const OPEN_VISIT: ReadonlySet<string> = new Set([
  PACKAGE_VISIT_STATUS.SCHEDULED,
  PACKAGE_VISIT_STATUS.IN_PROGRESS,
  PACKAGE_VISIT_STATUS.BLOCKED,
]);

/** Plans whose paid time has an end a new plan can follow. */
export function assertSwitchable(plan: CustomerPlanRecord): void {
  if (plan.cancellation || plan.status === 'CANCELLED') {
    throw new BookingError('PLAN_CANCELLED', 'This plan is cancelled', 409, 'planId', false);
  }
  if (plan.paymentStatus !== 'PAID' || !plan.activatedAt) {
    throw new BookingError('PLAN_NOT_PAID', 'Only a paid plan can be switched', 409, 'planId', false);
  }
  // A legacy auto-renewing plan got six months of washes for one payment, so it has no paid month to end.
  if (plan.billingPeriod === 'oneTime' || (plan.capacityEngine !== CAPACITY_ENGINE.V2 && plan.autoRenew)) {
    throw new BookingError('PLAN_CHANGE_NOT_SUPPORTED', 'This plan can only be changed by support', 409, 'planId', false);
  }
}

/**
 * First civil day after everything already paid for. V2: the end of the last paid cycle. Legacy plans
 * are paid once and never renew: the end of that period (six months for an old auto-renewing plan, which
 * got that many washes), or later while a paid wash is still open.
 */
export function paidServiceEnd(plan: CustomerPlanRecord, visits: readonly PackageVisitRecord[]): string {
  if (plan.capacityEngine === CAPACITY_ENGINE.V2) {
    const paid = plan.billingCycles?.find((cycle) => cycle.billingCycle === lastPaidCycle(plan));
    if (!paid) throw new BookingError('PLAN_NEEDS_REVIEW', 'This plan has to be checked by support before it can be changed', 409, 'planId', false);
    return paid.endDateExclusive;
  }
  const start = planningStartDate(plan, plan.activatedAt ?? plan.createdAt);
  const ends = [
    visitHorizonEndDate(start, plan),
    ...visits.filter((visit) => OPEN_VISIT.has(visit.status)).flatMap((visit) => visit.scheduleEndDate ?? visit.serviceDate ?? visit.schedule?.date ?? []),
  ];
  return addCalendarDays(ends.sort().at(-1)!, 1);
}

export function planToday(plan: CustomerPlanRecord, now: Date): string {
  return calendarDateInTimeZone(now, planTimezone(plan));
}

/** What the customer sees. Undefined when there is no switch, or the plan was cancelled before it was paid. */
export function switchView(input: {
  plan: CustomerPlanRecord;
  successor: CustomerPlanRecord | null;
  /** Not needed once the new plan is paid. */
  visits: readonly PackageVisitRecord[];
  leadDays: number;
  now: Date;
}): PlanSwitchView | undefined {
  const { plan, successor, visits, leadDays, now } = input;
  const pending = plan.pendingSwitch;
  if (!pending) return undefined;
  const paid = successor?.paymentStatus === 'PAID';
  if (plan.cancellation && !paid) return undefined;
  const today = planToday(plan, now);
  const end = paid ? undefined : paidServiceEnd(plan, visits);
  const startsOn = end === undefined
    ? successor!.requestedStartDate ?? calendarDateInTimeZone(new Date(successor!.activatedAt ?? successor!.createdAt), planTimezone(successor!))
    : end > today ? end : today;
  const payFrom = addCalendarDays(startsOn, -leadDays);
  const { successorPlanId: _id, ...target } = pending;
  const live = paid || successor?.status === 'PENDING_PAYMENT';
  return {
    ...target,
    startsOn,
    payFrom,
    status: paid ? 'paid' : payFrom <= today ? 'paymentDue' : 'scheduled',
    ...(live ? { newPlanId: successor!.planId } : {}),
  };
}
