import { createLogger } from '@api-hub/observability';

import type { PlanScheduleRepository } from '../repositories/plan-schedule.repository';
import type { CustomerPlanRecord } from '../types/customer-plan.types';
import type { PlanExceptionKind, PlanExceptionRecord } from '../types/plan-schedule.types';
import { CHECKOUT_METRIC, recordCheckoutMetric } from './checkout-metrics';

const logger = createLogger({ service: 'plan-exceptions', redactPII: true });

type ExceptionStore = Pick<PlanScheduleRepository, 'getException' | 'saveException'>;

/** Problems of a plan that need a person, or that a worker keeps retrying. One row per plan and kind. */
export class PlanExceptions {
  constructor(private readonly store: ExceptionStore, private readonly clock: () => Date) {}

  async open(
    plan: Pick<CustomerPlanRecord, 'planId' | 'vendorId' | 'location'>,
    kind: PlanExceptionKind,
    details: { code: string; message: string; affectedFromDate?: string },
  ): Promise<void> {
    const now = this.clock().toISOString();
    const current = await this.store.getException(plan.planId, kind);
    const open = current?.status === 'open' ? current : null;
    const record: PlanExceptionRecord = {
      planId: plan.planId,
      vendorId: plan.vendorId,
      ...(plan.location?.communityId ? { communityId: plan.location.communityId } : {}),
      kind,
      status: 'open',
      ...details,
      occurrences: (open?.occurrences ?? 0) + 1,
      openedAt: open?.openedAt ?? now,
      updatedAt: now,
    };
    await this.store.saveException(record);
    if (open) return;
    recordCheckoutMetric(CHECKOUT_METRIC.PLAN_EXCEPTION_OPENED);
    logger.warn({ event: 'plan_exception_opened', planId: plan.planId, kind, code: details.code, affectedFromDate: details.affectedFromDate });
  }

  async resolve(planId: string, kind: PlanExceptionKind): Promise<void> {
    const current = await this.store.getException(planId, kind);
    if (current?.status !== 'open') return;
    const now = this.clock().toISOString();
    await this.store.saveException({ ...current, status: 'resolved', resolvedAt: now, updatedAt: now });
    logger.info({ event: 'plan_exception_resolved', planId, kind });
  }
}
