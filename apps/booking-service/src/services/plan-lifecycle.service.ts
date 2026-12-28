import { randomUUID } from 'crypto';

import { customerPlanCancelledIdempotencyKey, SERVICE_WEEKDAYS } from '@api-hub/event-platform';
import { createChildLogger, createLogger } from '@api-hub/observability';

import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { planTimezone } from '../domain/plan-renewal';
import { isRolling } from '../domain/visit-generation';
import { calendarDateInTimeZone } from '../domain/vendor-package-visits';
import { BookingError } from '../errors';
import { getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import type { CustomerPlanRecord, PlanCancellation, VisitDay } from '../types/customer-plan.types';
import { getPlanCheckoutV2Service, type PlanCheckoutV2Service } from './plan-checkout-v2.service';
import { getPlanRollingAdoptionService, type PlanRollingAdoptionService } from './plan-rolling-adoption.service';
import { getVisitGenerationService, type VisitGenerationService } from './visit-generation.service';

const baseLogger = createLogger({ service: 'plan-lifecycle', redactPII: true });

export interface PlanLifecycleDependencies {
  plans: { getPlan(planId: string, options?: { consistent?: boolean }): Promise<CustomerPlanRecord | null> };
  checkout: Pick<PlanCheckoutV2Service, 'assertNoRenewalFinishing'>;
  generation: Pick<VisitGenerationService, 'changePlan' | 'run' | 'runQuietly' | 'cancelledOutbox'>;
  adoption: Pick<PlanRollingAdoptionService, 'adopt'>;
  clock: () => Date;
}

/** Changes a customer or an admin makes to a running subscription. Authorization is the caller's job. */
export class PlanLifecycleService {
  private readonly logger = createChildLogger(baseLogger, { service: 'PlanLifecycleService' });

  constructor(private readonly deps: PlanLifecycleDependencies) {}

  /**
   * Ends a paid plan from today. The decision is stored first; closing the visits and giving the capacity
   * back follow in the same call or, after a failure, from the worker. A visit already started is finished.
   */
  async cancel(plan: CustomerPlanRecord, actor: { type: PlanCancellation['requestedBy']; id: string }, reason?: string): Promise<CustomerPlanRecord> {
    if (plan.cancellation) return this.finish(plan);
    await this.prepare(plan);
    await this.deps.checkout.assertNoRenewalFinishing(plan);
    const now = this.deps.clock();
    const cancelled = await this.deps.generation.changePlan(
      plan.planId,
      (current) => {
        if (current.cancellation) return null;
        const { pendingScheduleChange: _pending, ...rest } = current;
        return {
          ...rest,
          status: 'CANCELLED',
          autoRenew: false,
          cancellation: {
            requestedAt: now.toISOString(),
            requestedBy: actor.type,
            actorId: actor.id,
            effectiveDate: calendarDateInTimeZone(now, planTimezone(current)),
            ...(reason ? { reason } : {}),
          },
        };
      },
      (next, nowIso) => [this.deps.generation.cancelledOutbox({
        entityType: 'CustomerPlanChangeOutbox',
        change: 'cancelled',
        eventId: randomUUID(),
        idempotencyKey: customerPlanCancelledIdempotencyKey(next.planId),
        correlationId: next.planId,
        payload: {
          planId: next.planId,
          customerId: next.customerId,
          vendorId: next.vendorId,
          offeringId: next.offeringId || next.packageId,
          ...(next.location.communityId ? { communityId: next.location.communityId } : {}),
          requestedBy: next.cancellation!.requestedBy,
          requestedAt: next.cancellation!.requestedAt,
          effectiveDate: next.cancellation!.effectiveDate,
          aggregateVersion: next.version,
        },
      }, nowIso)],
    );
    this.logger.info({ event: 'customer_plan_cancelled', planId: plan.planId, requestedBy: actor.type });
    return this.finish(cancelled);
  }

  /** Moves every billing cycle that has not started to other weekdays. The current cycle keeps its dates. */
  async changeServiceDays(plan: CustomerPlanRecord, days: readonly VisitDay[]): Promise<CustomerPlanRecord> {
    if (plan.cancellation) throw new BookingError('PLAN_CANCELLED', 'This plan is cancelled', 409, 'planId', false);
    const wanted = SERVICE_WEEKDAYS.filter((day) => days.includes(day)) as VisitDay[];
    const offered = plan.offeredServiceDays ?? plan.visitWindow.preferredDays ?? [];
    const outside = wanted.filter((day) => !offered.includes(day));
    if (outside.length > 0) {
      throw new BookingError('SERVICE_DAY_NOT_OFFERED', `Service days must be among ${offered.join(', ')}`, 409, 'preferredServiceDays', false);
    }
    const fixed = plan.includedServices.flatMap((service) => service.recurrence?.daysOfWeek ?? []);
    if (fixed.some((day) => !wanted.includes(day)) || plan.includedServices.every((service) => service.recurrence?.daysOfWeek)) {
      throw new BookingError('SERVICE_DAYS_FIXED', `This package is always serviced on ${[...new Set(fixed)].join(', ')}`, 409, 'preferredServiceDays', false);
    }
    if (!plan.pendingScheduleChange && sameDays(wanted, plan.visitWindow.preferredDays ?? [])) return plan;
    await this.prepare(plan);
    const now = this.deps.clock();
    const requested = await this.deps.generation.changePlan(plan.planId, (current) => {
      if (current.cancellation) throw new BookingError('PLAN_CANCELLED', 'This plan is cancelled', 409, 'planId', false);
      const today = calendarDateInTimeZone(now, planTimezone(current));
      const paid = current.paidBillingCycles ?? [1];
      const next = (current.billingCycles ?? [])
        .filter((cycle) => cycle.startDate > today && (current.autoRenew || paid.includes(cycle.billingCycle)))
        .sort((left, right) => left.billingCycle - right.billingCycle)[0];
      if (!next) {
        throw new BookingError('SCHEDULE_CHANGE_NOT_AVAILABLE', 'This plan has no later billing cycle to move', 409, undefined, false);
      }
      return { ...current, pendingScheduleChange: { preferredServiceDays: wanted, fromBillingCycle: next.billingCycle, requestedAt: now.toISOString() } };
    });
    const result = await this.deps.generation.runQuietly(plan.planId);
    if (result?.rejected) throw result.rejected;
    this.logger.info({ event: 'customer_plan_days_changed', planId: plan.planId, pending: !result });
    return (await this.deps.plans.getPlan(plan.planId, { consistent: true })) ?? requested;
  }

  private async finish(plan: CustomerPlanRecord): Promise<CustomerPlanRecord> {
    if (plan.cancellation?.completedAt) return plan;
    await this.deps.generation.runQuietly(plan.planId);
    return (await this.deps.plans.getPlan(plan.planId, { consistent: true })) ?? plan;
  }

  /** Both changes are carried out by the rolling generator, so a plan written in full at purchase is taken over first. */
  private async prepare(plan: CustomerPlanRecord): Promise<void> {
    if (plan.capacityEngine !== CAPACITY_ENGINE.V2) {
      throw new BookingError('PLAN_CHANGE_NOT_SUPPORTED', 'This plan can only be changed by support', 409, 'planId', false);
    }
    if (plan.paymentStatus !== 'PAID' || !plan.capacityReservationId) {
      throw new BookingError('PLAN_NOT_PAID', 'Only a paid plan can be changed', 409, 'planId', false);
    }
    if (isRolling(plan)) return;
    const { outcome } = await this.deps.adoption.adopt(plan.planId, { apply: true });
    if (outcome !== 'adopted' && outcome !== 'alreadyRolling') {
      throw new BookingError('PLAN_NEEDS_REVIEW', 'This plan has to be checked by support before it can be changed', 409, 'planId', false);
    }
  }
}

function sameDays(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((day) => right.includes(day));
}

let service: PlanLifecycleService | undefined;

export function getPlanLifecycleService(): PlanLifecycleService {
  service ??= new PlanLifecycleService({
    plans: getCustomerPlansRepository(),
    checkout: getPlanCheckoutV2Service(getCustomerPlansRepository()),
    generation: getVisitGenerationService(),
    adoption: getPlanRollingAdoptionService(),
    clock: () => new Date(),
  });
  return service;
}
