import { zonedTimeToUtcMs } from '@api-hub/event-platform';

import type { CustomerPlanRecord } from '../types/customer-plan.types';
import { RENEWAL_STATUS, type PlanBillingCycle, type PlanRenewalRecord, type PlanRenewalResponse } from '../types/plan-renewal.types';
import { addCalendarDays, OPERATIONS_TIMEZONE } from './vendor-package-visits';

export interface RenewalTiming {
  renewalLeadDays: number;
  renewalGraceDays: number;
}

export function planTimezone(plan: Pick<CustomerPlanRecord, 'visitWindow'>): string {
  return plan.visitWindow?.timezone?.trim() || OPERATIONS_TIMEZONE;
}

/** Midnight at the start of a civil date in the plan's timezone. */
export function startOfDayIso(date: string, timezone: string): string {
  return new Date(zonedTimeToUtcMs(date, 0, timezone)).toISOString();
}

export function lastPaidCycle(plan: Pick<CustomerPlanRecord, 'paidBillingCycles'>): number {
  return Math.max(...(plan.paidBillingCycles?.length ? plan.paidBillingCycles : [1]));
}

/** The renewal of one cycle, at the price the customer originally bought (RENEWAL_PRICE_POLICY.PURCHASED_PRICE). */
export function buildRenewal(
  plan: Pick<CustomerPlanRecord, 'planId' | 'customerId' | 'pricingSnapshot' | 'visitWindow'>,
  cycle: PlanBillingCycle,
  timing: RenewalTiming,
  nowIso: string,
): PlanRenewalRecord {
  const timezone = planTimezone(plan);
  const opensAt = startOfDayIso(addCalendarDays(cycle.startDate, -timing.renewalLeadDays), timezone);
  return {
    planId: plan.planId,
    customerId: plan.customerId,
    billingCycle: cycle.billingCycle,
    cycleStartDate: cycle.startDate,
    cycleEndDateExclusive: cycle.endDateExclusive,
    status: RENEWAL_STATUS.SCHEDULED,
    opensAt,
    payBy: startOfDayIso(addCalendarDays(cycle.startDate, timing.renewalGraceDays), timezone),
    amountMinor: plan.pricingSnapshot.totalMinor,
    currency: plan.pricingSnapshot.currency.toUpperCase(),
    nextActionAt: opensAt,
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function isPayable(renewal: PlanRenewalRecord, now: Date): boolean {
  return (renewal.status === RENEWAL_STATUS.SCHEDULED || renewal.status === RENEWAL_STATUS.DUE)
    && Date.parse(renewal.opensAt) <= now.getTime()
    && now.getTime() < Date.parse(renewal.payBy);
}

export function toRenewalResponse(renewal: PlanRenewalRecord, now: Date): PlanRenewalResponse {
  const payable = isPayable(renewal, now);
  return {
    billingCycle: renewal.billingCycle,
    cycleStartDate: renewal.cycleStartDate,
    cycleEndDateExclusive: renewal.cycleEndDateExclusive,
    // The worker may be a minute behind the clock; the customer sees the state the clock says.
    status: payable ? RENEWAL_STATUS.DUE : renewal.status,
    opensAt: renewal.opensAt,
    payBy: renewal.payBy,
    amountMinor: renewal.amountMinor,
    currency: renewal.currency,
    payable,
  };
}
