import { CAPACITY_CONTRACT_ERROR, CAPACITY_RENEWAL_RELEASE_REASON } from '@api-hub/event-platform';
import { createChildLogger, createLogger } from '@api-hub/observability';
import { BusinessRuleError, ConditionalWriteConflictError } from '@api-hub/utils';

import { CAPACITY_ENGINE, capacityV2Config, type CapacityV2Config } from '../configs/capacity-v2.config';
import { renewalDueOutbox, type PlanBillingOutboxItem } from '../domain/plan-billing-events';
import { isPayable, lastPaidCycle, planTimezone, startOfDayIso, toRenewalResponse } from '../domain/plan-renewal';
import { addCalendarDays, calendarDateInTimeZone } from '../domain/vendor-package-visits';
import { isRolling } from '../domain/visit-generation';
import { BookingError } from '../errors';
import {
  CapacityReservationRejectedError,
  getCapacityReservationGateway,
  type CapacityReservationGateway,
} from '../integrations/capacity-reservation.client';
import { getPlanCheckoutRepository, type PlanCheckoutRepository } from '../repositories/plan-checkout.repository';
import type { CustomerPlanRecord, PlanPaymentRecord } from '../types/customer-plan.types';
import type { PaymentProvider } from '../types/payment.types';
import { VISIT_ENTITLEMENT_STATUS } from '../types/plan-checkout.types';
import {
  RENEWAL_STATUS,
  type PlanRenewalHorizonRecord,
  type PlanRenewalRecord,
  type PlanRenewalResponse,
} from '../types/plan-renewal.types';
import { PLAN_EXCEPTION_KIND } from '../types/plan-schedule.types';
import { CHECKOUT_METRIC, recordCheckoutMetric } from './checkout-metrics';
import { getPlanCheckoutV2Service, type PlanCheckoutDependencies, type PlanCheckoutV2Service } from './plan-checkout-v2.service';
import type { PlanExceptions } from './plan-exceptions.service';
import { getVisitGenerationService } from './visit-generation.service';

const baseLogger = createLogger({ service: 'plan-renewals-service', redactPII: true });

const RECHECK_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
/** An order whose outcome the provider never told us cannot hold capacity for longer than this. */
const UNRESOLVED_PAYMENT_LIMIT_MS = 24 * 60 * 60 * 1000;
const REARM_WITHIN_DAYS = 3;

export interface PlanRenewalDependencies {
  plans: PlanCheckoutDependencies['plans'];
  checkout: PlanCheckoutRepository;
  capacity: Pick<CapacityReservationGateway, 'extendRenewalCycles'>;
  payments: PlanCheckoutV2Service;
  exceptions: PlanExceptions;
  config: () => CapacityV2Config;
  clock: () => Date;
}

/**
 * Renewal timetable of V2 auto-renewing plans. A renewal becomes payable a few
 * days before its cycle, keeps its reserved capacity through the grace period,
 * and is then either paid or given back. No money is taken without the customer:
 * there is no stored mandate, so each renewal is a normal checkout.
 *
 * Catalog sales state is deliberately never read here: closing sales stops new
 * purchases, while existing customers may still renew.
 */
export class PlanRenewalsService {
  private readonly logger = createChildLogger(baseLogger, { service: 'PlanRenewalsService' });

  constructor(private readonly deps: PlanRenewalDependencies) {}

  /** The next renewal as the customer should see it; undefined when the plan will not renew. */
  async view(plan: CustomerPlanRecord): Promise<PlanRenewalResponse | undefined> {
    if (!this.deps.config().renewalsEnabled || !renews(plan)) return undefined;
    const renewal = await this.deps.checkout.getRenewal(plan.planId, lastPaidCycle(plan) + 1);
    return renewal ? toRenewalResponse(renewal, this.deps.clock()) : undefined;
  }

  /** Customer pays the next cycle. Idempotent replays are answered by the caller before this. */
  async pay(input: { plan: CustomerPlanRecord; idempotencyKey: string; provider: PaymentProvider }): Promise<PlanPaymentRecord> {
    const { plan, idempotencyKey, provider } = input;
    if (!this.deps.config().renewalsEnabled || !renews(plan)) throw new BusinessRuleError('Plan is already paid');
    if (plan.pendingSwitch) {
      throw new BookingError('SWITCH_SCHEDULED', 'This plan is switching to another package; undo the switch to renew it', 409, 'planId', false);
    }
    for (let tries = 0; tries < 3; tries += 1) {
      const renewal = await this.requireNext(plan);
      const now = this.deps.clock();
      if (Date.parse(renewal.opensAt) > now.getTime()) {
        throw new BookingError('RENEWAL_NOT_DUE', `This plan can be renewed from ${renewal.opensAt}`, 409, undefined, false);
      }
      if (!isPayable(renewal, now)) {
        throw new BookingError('RENEWAL_EXPIRED', 'The time to renew this plan has passed; buy a new plan', 409, undefined, false);
      }
      try {
        return await this.deps.payments.initiateRenewal({ renewal, idempotencyKey, provider });
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
        const raced = await this.deps.plans.getIdempotentPayment(plan.customerId, plan.planId, idempotencyKey);
        if (raced) return this.deps.payments.advance(raced, 'customer');
      }
    }
    throw new BookingError('CHECKOUT_CONFLICT', 'The renewal changed during checkout; retry', 409, undefined, true);
  }

  private async requireNext(plan: CustomerPlanRecord): Promise<PlanRenewalRecord> {
    const billingCycle = lastPaidCycle(plan) + 1;
    const existing = await this.deps.checkout.getRenewal(plan.planId, billingCycle);
    if (existing) return existing;
    await this.ensureNext(plan);
    const created = await this.deps.checkout.getRenewal(plan.planId, billingCycle);
    if (!created) throw new BookingError('RENEWAL_NOT_DUE', 'The next billing cycle is not open for renewal yet', 409, undefined, true);
    return created;
  }

  private async ensureNext(plan: CustomerPlanRecord): Promise<void> {
    const next = await this.deps.payments.buildNextRenewal(plan, this.nowIso());
    if (!next) return;
    try {
      await this.deps.checkout.saveRenewal(next, null);
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
    }
  }

  // --- Scheduled work ---------------------------------------------------------

  /** Opens, lapses and extends whatever is due. One bad plan is backed off and never blocks the others. */
  async runDue(limit = this.deps.config().recoveryBatchSize): Promise<{ processed: number; failed: number }> {
    if (!this.deps.config().renewalsEnabled) return { processed: 0, failed: 0 };
    const due = await this.deps.checkout.listDueRenewals(this.nowIso(), limit);
    let failed = 0;
    for (const { planId, billingCycle } of due) {
      try {
        if (billingCycle) await this.runRenewal(planId, billingCycle);
        else await this.runHorizon(planId);
      } catch (error) {
        failed += 1;
        this.logger.error({ event: 'plan_renewal_work_failed', planId, billingCycle, code: (error as BookingError)?.code, error });
        await (billingCycle ? this.backOffRenewal(planId, billingCycle) : this.backOffHorizon(planId)).catch(() => undefined);
      }
    }
    return { processed: due.length, failed };
  }

  private async runRenewal(planId: string, billingCycle: number): Promise<void> {
    const renewal = await this.deps.checkout.getRenewal(planId, billingCycle);
    if (!renewal?.nextActionAt) return;
    const plan = await this.deps.plans.getPlan(planId);
    if (!plan) {
      await this.save(renewal, { nextActionAt: undefined });
      return;
    }
    if (plan.paidBillingCycles?.includes(billingCycle)) {
      await this.closePaid(plan, renewal);
      return;
    }
    if (!plan.autoRenew) {
      await this.save(renewal, { status: RENEWAL_STATUS.RELEASED, nextActionAt: undefined });
      return;
    }
    const now = this.deps.clock().getTime();
    if (now < Date.parse(renewal.payBy)) {
      if (renewal.status === RENEWAL_STATUS.SCHEDULED && now >= Date.parse(renewal.opensAt)) {
        recordCheckoutMetric(CHECKOUT_METRIC.RENEWAL_DUE);
        this.logger.info({ event: 'plan_renewal_due', planId, billingCycle, payBy: renewal.payBy });
        await this.save(
          renewal,
          { status: RENEWAL_STATUS.DUE, nextActionAt: renewal.payBy },
          // Nobody is asked to renew a package they are leaving; unpaid, its capacity is given back as usual.
          plan.pendingSwitch ? [] : renewalDueOutbox(renewal, this.nowIso()),
        );
      } else {
        await this.save(renewal, { nextActionAt: renewal.status === RENEWAL_STATUS.DUE ? renewal.payBy : renewal.opensAt });
      }
      return;
    }
    await this.lapse(renewal);
  }

  /** Grace is over: prove nothing was paid, then give this and every later cycle back. */
  private async lapse(renewal: PlanRenewalRecord): Promise<void> {
    const { planId, billingCycle } = renewal;
    const now = this.deps.clock().getTime();
    const outcome = await this.deps.payments.settleRenewalPayments(planId, billingCycle);
    const current = await this.deps.checkout.getRenewal(planId, billingCycle);
    if (!current || current.status === RENEWAL_STATUS.PAID) return;
    const unresolvedTooLong = now - Date.parse(renewal.payBy) >= UNRESOLVED_PAYMENT_LIMIT_MS;
    if (outcome === 'captured' || outcome === 'paid' || (outcome === 'pending' && !unresolvedTooLong)) {
      // Paid money always keeps its capacity; if this stays stuck, someone has to look.
      if (unresolvedTooLong) recordCheckoutMetric(CHECKOUT_METRIC.RENEWAL_ATTENTION);
      await this.save(current, { nextActionAt: new Date(now + RECHECK_MS).toISOString() });
      return;
    }
    await this.deps.payments.releaseRenewalCycles({
      planId,
      fromBillingCycle: billingCycle,
      reason: CAPACITY_RENEWAL_RELEASE_REASON.RENEWAL_NOT_PAID,
      idempotencyKey: `renewalLapsed:${planId}:${billingCycle}`,
    });
    recordCheckoutMetric(CHECKOUT_METRIC.RENEWAL_LAPSED);
    this.logger.info({ event: 'plan_renewal_lapsed', planId, billingCycle });
    await this.save(current, { status: RENEWAL_STATUS.RELEASED, nextActionAt: undefined });
  }

  /** The cycle was confirmed without this record being updated (an interrupted run, or an operator). */
  private async closePaid(plan: CustomerPlanRecord, renewal: PlanRenewalRecord): Promise<void> {
    const outcome = await this.deps.payments.settleRenewalPayments(plan.planId, renewal.billingCycle);
    if (outcome === 'paid') return;
    if (outcome === 'captured') {
      // Its own payment is still finishing and will close this record itself.
      await this.save(renewal, { nextActionAt: new Date(this.deps.clock().getTime() + RECHECK_MS).toISOString() });
      return;
    }
    const nowIso = this.nowIso();
    await this.deps.checkout.saveRenewal(
      { ...renewal, status: RENEWAL_STATUS.PAID, nextActionAt: undefined, version: renewal.version + 1, updatedAt: nowIso },
      renewal.version,
      await this.deps.payments.nextRenewalPuts(plan, renewal, nowIso),
    );
  }

  /** Tops the reserved horizon up to six months and schedules the next renewal if it was waiting for it. */
  private async runHorizon(planId: string): Promise<void> {
    const work = await this.deps.checkout.getHorizon(planId);
    if (!work) return;
    const plan = await this.deps.plans.getPlan(planId);
    if (!plan?.capacityReservationId) return this.deps.checkout.finishHorizon(work, null);
    if (!plan.autoRenew) {
      await this.deps.exceptions.resolve(planId, PLAN_EXCEPTION_KIND.COVERAGE_MISSING);
      // On the rolling calendar the generation run itself cancels visits whose capacity was given back.
      if (!isRolling(plan)) await this.releaseStrayVisits(plan);
      return this.deps.checkout.finishHorizon(work, null);
    }
    let result;
    try {
      result = await this.deps.capacity.extendRenewalCycles({ reservationId: plan.capacityReservationId });
    } catch (error) {
      if (!(error instanceof CapacityReservationRejectedError) || error.rejection.code !== CAPACITY_CONTRACT_ERROR.RENEWAL_CYCLE_RELEASED) throw error;
      return this.deps.checkout.finishHorizon(work, null);
    }
    const extended = await this.deps.payments.applyExtensions(plan, result.extensions);
    await this.ensureNext(extended);

    const timezone = planTimezone(plan);
    const today = calendarDateInTimeZone(this.deps.clock(), timezone);
    const again = (date: string): PlanRenewalHorizonRecord => ({
      planId,
      token: work.token,
      nextActionAt: startOfDayIso(date, timezone),
      updatedAt: this.nowIso(),
    });
    if (result.blocked) {
      recordCheckoutMetric(CHECKOUT_METRIC.RENEWAL_EXTENSION_BLOCKED);
      this.logger.warn({ event: 'plan_renewal_extension_blocked', planId, billingCycleCount: result.billingCycleCount, code: result.blocked.code });
      // Nothing reserved is given up. Someone must find another crew before this date; we keep trying daily.
      await this.deps.exceptions.open(plan, PLAN_EXCEPTION_KIND.COVERAGE_MISSING, {
        code: result.blocked.code,
        message: `Billing cycle ${result.blocked.billingCycle} could not be reserved: ${result.blocked.message}`,
        affectedFromDate: result.blocked.startDate,
      });
      return this.deps.checkout.finishHorizon(work, again(addCalendarDays(today, 1)));
    }
    await this.deps.exceptions.resolve(planId, PLAN_EXCEPTION_KIND.COVERAGE_MISSING);
    // The next payment asks again; only a cycle that is days away is waited for here.
    const soon = result.nextEligibleDate <= addCalendarDays(today, REARM_WITHIN_DAYS);
    const next = result.nextEligibleDate > today ? result.nextEligibleDate : addCalendarDays(today, 1);
    return this.deps.checkout.finishHorizon(work, soon ? again(next) : null);
  }

  /** Auto-renewal was turned off while new cycles were being written: cancel what the release could not see. */
  private async releaseStrayVisits(plan: CustomerPlanRecord): Promise<void> {
    const stray = (await this.deps.plans.listVisits(plan.planId))
      .some((visit) => visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.RENEWAL_RESERVED);
    if (!stray) return;
    await this.deps.payments.releaseRenewalCycles({
      planId: plan.planId,
      fromBillingCycle: lastPaidCycle(plan) + 1,
      reason: CAPACITY_RENEWAL_RELEASE_REASON.AUTO_RENEW_DISABLED,
      idempotencyKey: `autoRenewOff:${plan.planId}`,
    });
  }

  private async save(
    renewal: PlanRenewalRecord,
    patch: Partial<PlanRenewalRecord>,
    outbox: PlanBillingOutboxItem[] = [],
  ): Promise<void> {
    await this.deps.checkout.saveRenewal(
      { ...renewal, failures: undefined, ...patch, version: renewal.version + 1, updatedAt: this.nowIso() },
      renewal.version,
      outbox.map((item) => this.deps.checkout.billingOutboxPut(item)),
    );
  }

  private async backOffRenewal(planId: string, billingCycle: number): Promise<void> {
    const renewal = await this.deps.checkout.getRenewal(planId, billingCycle);
    if (!renewal?.nextActionAt) return;
    const failures = (renewal.failures ?? 0) + 1;
    await this.save(renewal, { failures, nextActionAt: this.backoffAt(failures) });
  }

  private async backOffHorizon(planId: string): Promise<void> {
    const work = await this.deps.checkout.getHorizon(planId);
    if (!work) return;
    const failures = (work.failures ?? 0) + 1;
    await this.deps.checkout.finishHorizon(work, { ...work, failures, nextActionAt: this.backoffAt(failures), updatedAt: this.nowIso() });
  }

  private backoffAt(failures: number): string {
    return new Date(this.deps.clock().getTime() + Math.min(60_000 * 2 ** Math.min(failures - 1, 10), MAX_BACKOFF_MS)).toISOString();
  }

  private nowIso(): string {
    return this.deps.clock().toISOString();
  }
}

function renews(plan: CustomerPlanRecord): boolean {
  return plan.capacityEngine === CAPACITY_ENGINE.V2 && plan.autoRenew && plan.paymentStatus === 'PAID' && Boolean(plan.capacityReservationId);
}

let service: PlanRenewalsService | undefined;

export function getPlanRenewalsService(plans: PlanCheckoutDependencies['plans']): PlanRenewalsService {
  service ??= new PlanRenewalsService({
    plans,
    checkout: getPlanCheckoutRepository(),
    capacity: getCapacityReservationGateway(),
    payments: getPlanCheckoutV2Service(plans),
    exceptions: getVisitGenerationService().exceptions,
    config: capacityV2Config,
    clock: () => new Date(),
  });
  return service;
}
