import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError, ForbiddenError, NotFoundError } from '@api-hub/utils';

import { capacityV2Config, type CapacityV2Config } from '../configs/capacity-v2.config';
import { lifecycleEventsEnabled } from '../configs/visit-review.config';
import { switchPaymentDueOutbox } from '../domain/plan-billing-events';
import { planTimezone, startOfDayIso } from '../domain/plan-renewal';
import { assertSwitchable, paidServiceEnd, planToday, switchView } from '../domain/plan-switch';
import { BookingError } from '../errors';
import { switchNoticeItem, type CustomerPlansRepository, type SwitchNotice, type SwitchNoticeItem } from '../repositories/customer-plans.repository';
import type { CustomerPlanRecord, PlanSwitchRequest, PlanSwitchView } from '../types/customer-plan.types';

const logger = createLogger({ service: 'plan-switch-service', redactPII: true });

export interface SwitchPurchase {
  /** The plan being left, as read. */
  current: CustomerPlanRecord;
  startsOn: string;
  /** An unpaid new plan this switch already has; it is returned instead of creating another. */
  existing?: CustomerPlanRecord;
}

/**
 * Moves a car to another package when the time already paid for ends. The wish is stored on the
 * current plan. A few days before that day the customer buys the new package through the ordinary
 * checkout (`replacesPlanId`), at its own price, starting on that day. Nothing is refunded or
 * charged for the difference, and until the new plan is paid the switch can be undone.
 */
export class PlanSwitchService {
  constructor(
    private readonly plans: Pick<CustomerPlansRepository, 'getPlan' | 'savePlan' | 'listVisits' | 'listPayments' | 'listCustomerPlans'>,
    private readonly config: () => CapacityV2Config = capacityV2Config,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Stores the wish. Asking again with another package replaces it. */
  async request(plan: CustomerPlanRecord, target: PlanSwitchRequest): Promise<CustomerPlanRecord> {
    assertSwitchable(plan);
    if (target.offeringId === (plan.offeringId || plan.packageId)) {
      throw new BookingError('SWITCH_SAME_PACKAGE', 'The car is already on this package', 409, 'switchTo.offeringId', false);
    }
    await this.assertNotHeldAlready(plan, target.offeringId);
    await this.withdrawUnpaid(plan);
    // Proves the end of the paid time is known before promising a switch.
    paidServiceEnd(plan, await this.plans.listVisits(plan.planId));
    const now = this.clock().toISOString();
    const saved = await this.save(plan, { ...plan, pendingSwitch: { ...target, requestedAt: now }, updatedAt: now },
      ...(lifecycleEventsEnabled() ? [switchNoticeItem({ planId: plan.planId, requestedAt: now, nextActionAt: now })] : []));
    logger.info({ event: 'customer_plan_switch_requested', planId: plan.planId, offeringId: target.offeringId });
    return saved;
  }

  /** Keeps the current package. Safe to repeat. */
  async undo(plan: CustomerPlanRecord): Promise<CustomerPlanRecord> {
    if (!plan.pendingSwitch) return plan;
    await this.withdrawUnpaid(plan);
    const { pendingSwitch: _switch, ...rest } = plan;
    const saved = await this.save(plan, { ...rest, updatedAt: this.clock().toISOString() });
    logger.info({ event: 'customer_plan_switch_undone', planId: plan.planId });
    return saved;
  }

  async view(plan: CustomerPlanRecord): Promise<PlanSwitchView | undefined> {
    if (!plan.pendingSwitch) return undefined;
    const successor = await this.successor(plan);
    const visits = successor?.paymentStatus === 'PAID' ? [] : await this.plans.listVisits(plan.planId);
    return switchView({ plan, successor, visits, leadDays: this.leadDays(), now: this.clock() });
  }

  /** Checks a purchase that says it replaces a plan, and fixes the day it starts. */
  async purchase(
    customerId: string,
    command: { replacesPlanId: string; offeringId: string; vehicleId: string; location: { communityId: string } },
  ): Promise<SwitchPurchase> {
    const current = await this.plans.getPlan(command.replacesPlanId, { consistent: true });
    if (!current) throw new NotFoundError(`Plan with ID ${command.replacesPlanId} not found`);
    if (current.customerId !== customerId) throw new ForbiddenError('Not authorized to access this plan');
    assertSwitchable(current);
    if (current.pendingSwitch?.offeringId !== command.offeringId) {
      throw new BookingError('SWITCH_NOT_REQUESTED', 'Ask to switch this plan to the package first', 409, 'replacesPlanId', false);
    }
    if (current.vehicleId !== command.vehicleId || current.location.communityId !== command.location.communityId) {
      throw new BookingError('SWITCH_MISMATCH', 'A switch keeps the same car and community', 409, 'vehicleId', false);
    }
    const successor = await this.successor(current);
    if (successor?.paymentStatus === 'PAID') throw alreadyPaid();
    const view = (await this.view(current))!;
    if (view.status === 'scheduled') {
      throw new BookingError('SWITCH_NOT_DUE', `The new plan can be paid from ${view.payFrom}`, 409, 'replacesPlanId', false);
    }
    const reusable = successor?.status === 'PENDING_PAYMENT' ? successor : undefined;
    return { current, startsOn: view.startsOn, ...(reusable ? { existing: reusable } : {}) };
  }

  /** Cancels the new plan while it is unpaid, so it cannot be paid after the customer changed their mind. */
  private async withdrawUnpaid(plan: CustomerPlanRecord): Promise<void> {
    const successor = await this.successor(plan);
    if (!successor) return;
    if (successor.paymentStatus === 'PAID') throw alreadyPaid();
    if (successor.status !== 'PENDING_PAYMENT') return;
    const now = this.clock();
    const paying = (await this.plans.listPayments(successor.planId))
      .some((payment) => payment.status === 'PAID'
        || (payment.status === 'PENDING' && (Boolean(payment.capturedAt) || Date.parse(payment.expiresAt) > now.getTime())));
    if (paying) {
      throw new BookingError('SWITCH_PAYMENT_IN_PROGRESS', 'The new plan is being paid; try again in a few minutes', 409, 'planId', true);
    }
    await this.save(successor, { ...successor, status: 'CANCELLED', updatedAt: now.toISOString() });
  }

  /** Another plan may already cover this car with the wanted package: older data can hold two plans for one car. */
  private async assertNotHeldAlready(plan: CustomerPlanRecord, offeringId: string): Promise<void> {
    const others = (await this.plans.listCustomerPlans(plan.customerId)).filter((other) =>
      other.planId !== plan.planId
      && other.planId !== plan.pendingSwitch?.successorPlanId
      && other.vehicleId === plan.vehicleId
      && (other.offeringId || other.packageId) === offeringId
      && other.paymentStatus === 'PAID'
      && !other.cancellation && other.status !== 'CANCELLED');
    for (const other of others) {
      const renews = other.autoRenew && !other.pendingSwitch;
      if (renews || paidServiceEnd(other, await this.plans.listVisits(other.planId)) > planToday(other, this.clock())) {
        throw new BookingError('SWITCH_TARGET_ALREADY_HELD', 'This car already has a plan for that package', 409, 'switchTo.offeringId', false);
      }
    }
  }

  private async successor(plan: CustomerPlanRecord): Promise<CustomerPlanRecord | null> {
    const planId = plan.pendingSwitch?.successorPlanId;
    return planId ? this.plans.getPlan(planId, { consistent: true }) : null;
  }

  private async save(read: CustomerPlanRecord, next: CustomerPlanRecord, ...notices: SwitchNoticeItem[]): Promise<CustomerPlanRecord> {
    try {
      return await this.plans.savePlan({ ...next, version: read.version + 1 }, read.version, ...notices);
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      throw new BookingError('PLAN_VERSION_CONFLICT', 'The plan changed at the same time; retry', 409, undefined, true);
    }
  }

  private leadDays(): number {
    return this.config().planSwitchLeadDays;
  }
}

/**
 * Tells customers once that the plan they switch to can be paid. The plan is read again each time,
 * so an undone, replaced, cancelled or already paid switch ends silently, and a start that moved
 * (a wash was rescheduled past the month) moves the notice with it.
 */
export class PlanSwitchNoticeService {
  constructor(
    private readonly plans: Pick<CustomerPlansRepository, 'getPlan' | 'listDueSwitchNotices' | 'deferSwitchNotice' | 'closeSwitchNotice'>,
    private readonly switches: Pick<PlanSwitchService, 'view'>,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async runDue(limit = 25): Promise<{ processed: number; failed: number }> {
    const due = await this.plans.listDueSwitchNotices(this.clock().toISOString(), limit);
    let failed = 0;
    for (const notice of due) {
      try {
        await this.run(notice);
      } catch (error) {
        // Another run finished it first.
        if (error instanceof ConditionalWriteConflictError) continue;
        failed += 1;
        logger.error({ event: 'plan_switch_notice_failed', planId: notice.planId, error });
        // Later, so one bad plan never blocks the others.
        await this.plans.deferSwitchNotice({ ...notice, nextActionAt: new Date(this.clock().getTime() + RETRY_MS).toISOString() }).catch(() => undefined);
      }
    }
    return { processed: due.length, failed };
  }

  private async run(notice: SwitchNotice): Promise<void> {
    const plan = await this.plans.getPlan(notice.planId, { consistent: true });
    const current = plan?.pendingSwitch?.requestedAt === notice.requestedAt;
    const view = plan && current ? await this.switches.view(plan) : undefined;
    if (!plan || !view || view.status === 'paid') return this.plans.closeSwitchNotice(notice);
    if (view.status === 'scheduled') {
      return this.plans.deferSwitchNotice({ ...notice, nextActionAt: startOfDayIso(view.payFrom, planTimezone(plan)) });
    }
    await this.plans.closeSwitchNotice(notice, switchPaymentDueOutbox(plan, { requestedAt: notice.requestedAt, startsOn: view.startsOn }, this.clock().toISOString()));
    logger.info({ event: 'customer_plan_switch_payment_due', planId: plan.planId, startsOn: view.startsOn });
  }
}

const RETRY_MS = 15 * 60 * 1000;

function alreadyPaid(): BookingError {
  return new BookingError('SWITCH_ALREADY_PAID', 'The new plan is already paid', 409, 'planId', false);
}
