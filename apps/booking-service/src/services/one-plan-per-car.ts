import { capacityV2Config, CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { paidServiceEnd, planToday } from '../domain/plan-switch';
import { addCalendarDays } from '../domain/vendor-package-visits';
import { BookingError } from '../errors';
import type { CustomerPlansRepository } from '../repositories/customer-plans.repository';
import type { CustomerPlanRecord, PlanBillingPeriod } from '../types/customer-plan.types';
import { PACKAGE_VISIT_STATUS } from '../types/package-visit.types';

type Plans = Pick<CustomerPlansRepository, 'listCustomerPlans' | 'listVisits'>;

export interface CarPurchase {
  customerId: string;
  vehicleId: string;
  billingPeriod: PlanBillingPeriod;
  /** Set when an existing unpaid order is being paid. */
  planId?: string;
  requestedStartDate?: string;
  replacesPlanId?: string;
}

/**
 * A car has one recurring plan at a time; to change it the customer switches. Checked when an order
 * is made and again when its payment starts, because a car can collect several unpaid orders.
 * One-time washes are not plans: they neither need a free car nor occupy it. An order that starts
 * when the current plan ends is allowed.
 */
export async function assertCarHasNoPlan(plans: Plans, purchase: CarPurchase, now = new Date()): Promise<void> {
  if (purchase.billingPeriod === 'oneTime') return;
  const all = await plans.listCustomerPlans(purchase.customerId);
  const replaced = purchase.replacesPlanId ? all.find((plan) => plan.planId === purchase.replacesPlanId) : undefined;
  // A car that already had two plans may still switch one of them. Only a plan bought after the switch was asked for stops it.
  const since = replaced?.pendingSwitch?.requestedAt;
  const others = all.filter((plan) =>
    plan.vehicleId === purchase.vehicleId
    && plan.planId !== purchase.planId
    && plan.planId !== purchase.replacesPlanId
    && plan.billingPeriod !== 'oneTime'
    && plan.paymentStatus === 'PAID'
    && !plan.cancellation && plan.status !== 'CANCELLED'
    && (!since || (plan.activatedAt ?? plan.createdAt) > since));
  for (const plan of others) {
    const today = planToday(plan, now);
    const startsOn = purchase.requestedStartDate && purchase.requestedStartDate > today ? purchase.requestedStartDate : today;
    if (await occupies(plans, plan, startsOn, today)) {
      throw new BookingError(
        'CAR_ALREADY_HAS_PLAN',
        'This car already has a plan. Switch that plan to another package instead of buying a second one',
        409,
        'vehicleId',
        false,
      );
    }
  }
}

async function occupies(plans: Plans, plan: CustomerPlanRecord, startsOn: string, today: string): Promise<boolean> {
  const visits = await plans.listVisits(plan.planId);
  const open = visits.some((visit) => visit.status === PACKAGE_VISIT_STATUS.SCHEDULED
    || visit.status === PACKAGE_VISIT_STATUS.IN_PROGRESS || visit.status === PACKAGE_VISIT_STATUS.BLOCKED);
  const renews = plan.capacityEngine === CAPACITY_ENGINE.V2 && plan.autoRenew && !plan.pendingSwitch;
  // Every wash is used and no further month follows.
  if (!renews && plan.remainingVisits === 0 && !open) return false;
  const end = paidServiceEnd(plan, visits);
  // An unpaid renewal keeps its washes, and can still be paid, until the grace period ends.
  if (renews) return today < addCalendarDays(end, capacityV2Config().renewalGraceDays);
  return end > startsOn;
}
