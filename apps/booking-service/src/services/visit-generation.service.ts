import { randomUUID } from 'crypto';

import { customerPlanScheduleChangedIdempotencyKey } from '@api-hub/event-platform';
import { createChildLogger, createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityV2Config, type CapacityV2Config } from '../configs/capacity-v2.config';
import { planTimezone, startOfDayIso } from '../domain/plan-renewal';
import {
  generationThrough,
  isRolling,
  nextGenerationAt,
  occurrencesOf,
  planGeneration,
  planProgress,
  progressFields,
  revisionOf,
  scheduleIdFor,
  visitDay,
  type GenerationWork,
  type PlanOccurrence,
} from '../domain/visit-generation';
import { entitledVisits } from '../domain/v2-visit-rules';
import { addCalendarDays, calendarDateInTimeZone } from '../domain/vendor-package-visits';
import { BookingError } from '../errors';
import { CapacityReservationRejectedError, getCapacityReservationGateway, type CapacityReservationGateway } from '../integrations/capacity-reservation.client';
import { SqsVisitGenerationQueue, type VisitGenerationQueue } from '../integrations/visit-generation.queue';
import { getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import { getPlanCheckoutRepository, type PlanCheckoutRepository } from '../repositories/plan-checkout.repository';
import { getPlanScheduleRepository, type PlanScheduleRepository, type ScheduleTransactItem } from '../repositories/plan-schedule.repository';
import type { CustomerPlanRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import type { CustomerPlanChangeOutboxRecord } from '../types/plan-checkout.types';
import {
  PLAN_EXCEPTION_KIND,
  VISIT_GENERATION_MESSAGE_VERSION,
  VISIT_GENERATION_STRATEGY,
  type PlanScheduleRecord,
  type PlanScheduleRevisionRecord,
  type PlanScheduleTerms,
} from '../types/plan-schedule.types';
import { CHECKOUT_METRIC, recordCheckoutMetric } from './checkout-metrics';
import { PlanExceptions } from './plan-exceptions.service';

const baseLogger = createLogger({ service: 'visit-generation', redactPII: true });

const MAX_PASSES = 5;
const LAST_DATE = '9999-12-31';
/** A visit and its history row are written together, so 40 visits stay under DynamoDB's 100 writes. */
const CREATE_CHUNK = 40;
const UPDATE_CHUNK = 90;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 60 * 60_000;
/** Consecutive failures before a person is asked to look. */
const FAILURES_BEFORE_EXCEPTION = 3;
/** How long a dispatched plan stays hidden from the next dispatcher. */
const CLAIM_MS = 15 * 60_000;
const WAIT_FOR_TRANSFER_MS = 2 * 60_000;
/** Plans the dispatcher handles itself when there is no queue (local runs). */
const INLINE_LIMIT = 25;

export interface GenerationResult {
  /** `busy`: another worker holds the plan and already sees its latest state. */
  status: 'done' | 'busy' | 'notRolling';
  created: number;
  updated: number;
  /** A requested change of days that capacity refused. The plan kept its old days. */
  rejected?: CapacityReservationRejectedError;
}

export interface VisitGenerationDependencies {
  plans: {
    getPlan(planId: string, options?: { consistent?: boolean }): Promise<CustomerPlanRecord | null>;
    listVisits(planId: string, options?: { consistent?: boolean }): Promise<PackageVisitRecord[]>;
  };
  schedules: PlanScheduleRepository;
  checkout: Pick<PlanCheckoutRepository, 'getHorizon' | 'horizonPut'>;
  capacity: Pick<CapacityReservationGateway, 'listAllocations' | 'releasePlan' | 'reviseSchedule'>;
  config: () => CapacityV2Config;
  clock: () => Date;
  queue?: () => VisitGenerationQueue;
}

/**
 * Keeps the visit records of a rolling plan equal to what Availability has reserved for it.
 *
 * `run` is the only writer of rolling visits besides delivery and transfers. It never reserves
 * anything: a visit exists only for an allocation that is already sold or renewal-reserved. Every
 * plan change (paid renewal, release, cancellation, new days) is first committed to the plan and
 * then carried out by a run, so a crash at any point is finished by the next one.
 */
export class VisitGenerationService {
  private readonly logger = createChildLogger(baseLogger, { service: 'VisitGenerationService' });
  readonly exceptions: PlanExceptions;

  constructor(private readonly deps: VisitGenerationDependencies) {
    this.exceptions = new PlanExceptions(deps.schedules, deps.clock);
  }

  // --- Start ----------------------------------------------------------------------

  /** First schedule of a plan. The caller stores `items` in the same transaction as the plan, and only `visits` of all reserved ones. */
  begin(input: {
    plan: CustomerPlanRecord;
    terms: PlanScheduleTerms;
    reserved: readonly PackageVisitRecord[];
    reason: PlanScheduleRevisionRecord['reason'];
    now: string;
  }): { visits: PackageVisitRecord[]; patch: Pick<CustomerPlanRecord, 'generationStrategy' | 'scheduleVersion' | 'visitGeneratedThroughDate'>; items: ScheduleTransactItem[] } {
    const { plan, terms, now } = input;
    const { visitGeneration } = this.deps.config();
    const timezone = planTimezone(plan);
    const today = calendarDateInTimeZone(new Date(now), timezone);
    const through = generationThrough(today, visitGeneration.horizonDays);
    const schedule: PlanScheduleRecord = {
      ...terms,
      scheduleId: scheduleIdFor(plan.planId),
      planId: plan.planId,
      vendorId: plan.vendorId,
      timezone,
      version: 1,
      effectiveFromDate: plan.billingCycles?.[0]?.startDate ?? today,
      generatedThroughDate: through,
      lastGeneratedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    const later = input.reserved.map(visitDay).filter((date) => date > through).sort()[0];
    const next = nextGenerationAt({ plan, nextDate: later, today, timezone, config: visitGeneration });
    return {
      visits: input.reserved
        .filter((visit) => visitDay(visit) <= through)
        .map((visit) => ({ ...visit, planScheduleId: schedule.scheduleId, scheduleVersion: 1, originalOccurrenceDate: visit.originalOccurrenceDate ?? visit.serviceDate })),
      patch: { generationStrategy: VISIT_GENERATION_STRATEGY.ROLLING_GENERATION_V2, scheduleVersion: 1, visitGeneratedThroughDate: through },
      items: [
        this.deps.schedules.schedulePut({ ...schedule, ...(next ? { nextGenerationAt: next } : {}) }, { absent: true }),
        this.deps.schedules.revisionPut(revisionOf(schedule, input.reason, now)),
      ],
    };
  }

  // --- Plan changes ------------------------------------------------------------

  /** Commits a change to a rolling plan and stops any worker that read the plan before it. `change` may run again on fresh state. */
  async changePlan(
    planId: string,
    change: (plan: CustomerPlanRecord) => CustomerPlanRecord | null,
    extra: (next: CustomerPlanRecord, nowIso: string) => ScheduleTransactItem[] = () => [],
  ): Promise<CustomerPlanRecord> {
    for (let attempt = 1; ; attempt += 1) {
      const plan = await this.deps.plans.getPlan(planId, { consistent: true });
      if (!plan) throw new BookingError('PLAN_NOT_FOUND', `Plan ${planId} not found`, 404, 'planId', false);
      const changed = change(plan);
      if (!changed) return plan;
      const nowIso = this.nowIso();
      const next = { ...changed, updatedAt: nowIso, version: plan.version + 1 };
      try {
        await this.deps.schedules.commit([
          this.deps.schedules.planPut(next, plan.version),
          this.deps.schedules.fence(planId, nowIso),
          ...extra(next, nowIso),
        ]);
        return next;
      } catch (error) {
        if (!isContention(error)) throw error;
        if (attempt >= MAX_PASSES) throw new BookingError('PLAN_VERSION_CONFLICT', 'The plan changed at the same time; retry', 409, undefined, true);
        await pause(attempt);
      }
    }
  }

  cancelledOutbox(record: CustomerPlanChangeOutboxRecord, nowIso: string): ScheduleTransactItem {
    return this.deps.schedules.outboxPut(record, nowIso);
  }

  /** Runs now, for callers whose change is already committed: a failure here is finished by the dispatcher. */
  async runQuietly(planId: string): Promise<GenerationResult | undefined> {
    try {
      return await this.run(planId);
    } catch (error) {
      this.logger.warn({ event: 'visit_generation_deferred', planId, code: (error as BookingError)?.code });
      return undefined;
    }
  }

  // --- One plan -----------------------------------------------------------------

  async run(planId: string): Promise<GenerationResult> {
    return this.attempt(planId, false);
  }

  /** Rollback: writes every reserved visit of the plan and takes it off the rolling calendar. */
  async revert(planId: string): Promise<GenerationResult> {
    return this.attempt(planId, true);
  }

  private async attempt(planId: string, revert: boolean): Promise<GenerationResult> {
    const token = randomUUID();
    const totals = { created: 0, updated: 0 };
    for (let pass = 1; ; pass += 1) {
      const now = this.deps.clock();
      const until = new Date(now.getTime() + this.deps.config().visitGeneration.leaseSeconds * 1_000).toISOString();
      const schedule = await this.deps.schedules.acquire(planId, token, now.toISOString(), until);
      if (!schedule) return { status: (await this.deps.schedules.getSchedule(planId)) ? 'busy' : 'notRolling', ...totals };
      try {
        const rejected = await this.pass(schedule, token, totals, revert);
        return { status: 'done', ...totals, ...(rejected ? { rejected } : {}) };
      } catch (error) {
        if (isContention(error) && pass < MAX_PASSES) {
          // The plan, a visit or the lease changed while we worked: start over from what is stored now.
          recordCheckoutMetric(CHECKOUT_METRIC.GENERATION_DUPLICATE_PREVENTED);
          await pause(pass);
          continue;
        }
        await this.recordFailure(planId, token, error);
        throw error;
      }
    }
  }

  private async pass(
    schedule: PlanScheduleRecord,
    token: string,
    totals: { created: number; updated: number },
    revert: boolean,
  ): Promise<CapacityReservationRejectedError | undefined> {
    const { schedules, plans, capacity } = this.deps;
    const { visitGeneration } = this.deps.config();
    let plan = await plans.getPlan(schedule.planId, { consistent: true });
    if (!plan || !isRolling(plan) || !plan.capacityReservationId) {
      await schedules.commit([schedules.schedulePut(finished(schedule, this.nowIso(), undefined), { leaseToken: token })]);
      return undefined;
    }
    const reservationId = plan.capacityReservationId;
    let rejected: CapacityReservationRejectedError | undefined;
    if (plan.pendingScheduleChange && !plan.cancellation) {
      ({ plan, schedule, rejected } = await this.applyDayChange(plan, schedule, token));
    }

    const timezone = planTimezone(plan);
    const today = calendarDateInTimeZone(this.deps.clock(), timezone);
    const through = revert ? LAST_DATE : generationThrough(today, visitGeneration.horizonDays);
    const now = this.nowIso();
    // Visits before allocations: a transfer that finishes in between fails our version check instead of being undone.
    let visits = await plans.listVisits(plan.planId, { consistent: true });
    const occurrences = occurrencesOf(plan.planId, await capacity.listAllocations(reservationId));
    const work = planGeneration({ plan, schedule, occurrences, visits, reservationId, today, through, now });

    for (let i = 0; i < work.create.length; i += CREATE_CHUNK) {
      const create = work.create.slice(i, i + CREATE_CHUNK);
      await schedules.applyVisits({ planId: plan.planId, leaseToken: token, create });
      totals.created += create.length;
    }
    for (let i = 0; i < work.update.length; i += UPDATE_CHUNK) {
      const update = work.update.slice(i, i + UPDATE_CHUNK);
      await schedules.applyVisits({ planId: plan.planId, leaseToken: token, update });
      totals.updated += update.length;
    }
    const changed = new Map(work.update.map(({ next }) => [next.visitId, next]));
    visits = [...visits.map((visit) => changed.get(visit.visitId) ?? visit), ...work.create];

    if (work.mismatched.length > 0) await this.assertStillMismatched(plan.planId, work.mismatched);
    await this.reportFindings(plan, work, through);

    let cancellation = plan.cancellation;
    if (cancellation && !cancellation.completedAt && work.waiting === 0) {
      cancellation = await this.settleCancellation(plan, reservationId, occurrences, visits);
    }
    const progress = planProgress(plan, visits);
    const nextPlan: CustomerPlanRecord = {
      ...plan,
      ...progressFields(progress),
      ...(plan.cancellation ? { cancellation } : { visitGeneratedThroughDate: through }),
      updatedAt: now,
      version: plan.version + 1,
    };
    if (revert) {
      if (work.waiting > 0 || (plan.cancellation && !cancellation?.completedAt)) {
        throw new BookingError('PLAN_BUSY', 'A visit of this plan is being changed; retry', 409, undefined, true);
      }
      delete nextPlan.visitGeneratedThroughDate;
      nextPlan.generationStrategy = VISIT_GENERATION_STRATEGY.LEGACY_PREGENERATED;
      await schedules.commit([
        schedules.schedulePut(finished(schedule, now, undefined), { leaseToken: token }),
        schedules.planPut(nextPlan, plan.version),
      ]);
      return rejected;
    }
    let next = nextGenerationAt({ plan, nextDate: work.nextDate, today, timezone, config: visitGeneration });
    if (work.waiting > 0) next = new Date(this.deps.clock().getTime() + WAIT_FOR_TRANSFER_MS).toISOString();
    else if (this.coverageShort(plan, through)) next = earliest(next, startOfDayIso(addCalendarDays(today, 1), timezone));
    await schedules.commit([
      schedules.schedulePut({ ...finished(schedule, now, next), generatedThroughDate: plan.cancellation ? schedule.generatedThroughDate : through }, { leaseToken: token }),
      schedules.planPut(nextPlan, plan.version),
    ]);

    if ((schedule.failures ?? 0) >= FAILURES_BEFORE_EXCEPTION) await this.exceptions.resolve(plan.planId, PLAN_EXCEPTION_KIND.GENERATION_FAILED);
    if (work.create.length > 0) recordCheckoutMetric(CHECKOUT_METRIC.VISITS_GENERATED, work.create.length);
    if (work.late.length > 0) recordCheckoutMetric(CHECKOUT_METRIC.VISITS_GENERATED_LATE, work.late.length);
    if (work.update.length > 0) recordCheckoutMetric(CHECKOUT_METRIC.RECONCILIATION_REPAIRS, work.update.length);
    this.logger.info({
      event: 'visit_generation_done',
      planId: plan.planId,
      scheduleVersion: schedule.version,
      generatedThroughDate: through,
      created: work.create.length,
      updated: work.update.length,
      mismatched: work.mismatched.length,
      nextGenerationAt: next,
    });
    return rejected;
  }

  /** A visit that was moved while we compared is not a contradiction; only an unchanged one is. */
  private async assertStillMismatched(planId: string, suspects: PackageVisitRecord[]): Promise<void> {
    const current = new Map((await this.deps.plans.listVisits(planId, { consistent: true })).map((visit) => [visit.visitId, visit]));
    if (suspects.some((visit) => current.get(visit.visitId)?.version !== visit.version)) {
      throw new ConditionalWriteConflictError(new Error('A visit moved during comparison'));
    }
  }

  /** Written before the cursor moves, so the cursor never passes a problem that nobody can see. */
  private async reportFindings(plan: CustomerPlanRecord, work: GenerationWork, through: string): Promise<void> {
    if (work.mismatched.length > 0) {
      await this.exceptions.open(plan, PLAN_EXCEPTION_KIND.VISIT_MISMATCH, {
        code: 'VISIT_NOT_IN_RESERVATION',
        message: `${work.mismatched.length} open visits do not match the reserved capacity`,
        affectedFromDate: work.mismatched.map(visitDay).sort()[0],
      });
    } else {
      await this.exceptions.resolve(plan.planId, PLAN_EXCEPTION_KIND.VISIT_MISMATCH);
    }
    if (!this.coverageShort(plan, through)) return;
    await this.exceptions.open(plan, PLAN_EXCEPTION_KIND.COVERAGE_MISSING, {
      code: 'HORIZON_BELOW_GENERATION',
      message: 'Reserved capacity ends inside the period visits are created for',
      affectedFromDate: lastCycleEnd(plan),
    });
    // The extension worker owns the repair; make sure it still has this plan on its list.
    if (!(await this.deps.checkout.getHorizon(plan.planId))) {
      const now = this.nowIso();
      await this.deps.schedules.commit([this.deps.checkout.horizonPut({ planId: plan.planId, nextActionAt: now, token: randomUUID(), updatedAt: now })]);
    }
  }

  private coverageShort(plan: CustomerPlanRecord, through: string): boolean {
    const end = lastCycleEnd(plan);
    return through !== LAST_DATE && plan.autoRenew && !plan.cancellation && end !== undefined && end <= through;
  }

  // --- Carrying out plan changes ---------------------------------------------------

  /** Open visits are already closed, so nobody can start one; now its capacity can go back on sale. */
  private async settleCancellation(
    plan: CustomerPlanRecord,
    reservationId: string,
    occurrences: readonly PlanOccurrence[],
    visits: readonly PackageVisitRecord[],
  ): Promise<NonNullable<CustomerPlanRecord['cancellation']>> {
    const cancellation = plan.cancellation!;
    const delivered = entitledVisits([...visits]);
    const started = new Set(delivered.filter((visit) => visitDay(visit) >= cancellation.effectiveDate).map((visit) => visit.occurrenceId));
    await this.deps.capacity.releasePlan({
      reservationId,
      fromDate: cancellation.effectiveDate,
      keepOrdinals: occurrences.filter((item) => started.has(item.allocation.occurrenceId)).map((item) => item.allocation.ordinal),
      idempotencyKey: `planCancelled:${plan.planId}`,
    });
    const paid = new Set(plan.paidBillingCycles ?? [1]);
    const bought = (plan.billingCycles ?? [])
      .filter((cycle) => paid.has(cycle.billingCycle))
      .flatMap((cycle) => Object.values(cycle.visitsByService ?? {}))
      .reduce((sum, count) => sum + count, 0);
    const unusedPaidVisits = Math.max(0, bought - delivered.length);
    if (unusedPaidVisits > 0) {
      await this.exceptions.open(plan, PLAN_EXCEPTION_KIND.CANCELLATION_REVIEW, {
        code: 'PAID_VISITS_NOT_DELIVERED',
        message: `${unusedPaidVisits} paid visits were not delivered; no refund was made automatically`,
        affectedFromDate: cancellation.effectiveDate,
      });
    }
    recordCheckoutMetric(CHECKOUT_METRIC.PLAN_CANCELLED);
    return { ...cancellation, completedAt: this.nowIso(), unusedPaidVisits };
  }

  /** Reserves the new days, then records them as the next schedule version. A refusal leaves the old schedule untouched. */
  private async applyDayChange(
    plan: CustomerPlanRecord,
    schedule: PlanScheduleRecord,
    token: string,
  ): Promise<{ plan: CustomerPlanRecord; schedule: PlanScheduleRecord; rejected?: CapacityReservationRejectedError }> {
    const { schedules } = this.deps;
    const { pendingScheduleChange: wanted, ...settled } = plan;
    let result;
    try {
      result = await this.deps.capacity.reviseSchedule({
        reservationId: plan.capacityReservationId!,
        fromBillingCycle: wanted!.fromBillingCycle,
        preferredDays: wanted!.preferredServiceDays,
      });
    } catch (error) {
      if (!(error instanceof CapacityReservationRejectedError) || error.retryable) throw error;
      const kept = { ...settled, updatedAt: this.nowIso(), version: plan.version + 1 };
      await schedules.commit([schedules.planPut(kept, plan.version), schedules.schedulePut(schedule, { leaseToken: token })]);
      return { plan: kept, schedule, rejected: error };
    }
    const now = this.nowIso();
    const moved = new Map(result.billingCycles.map((cycle) => [cycle.billingCycle, cycle.visitsByService]));
    const first = plan.billingCycles?.find((cycle) => cycle.billingCycle === wanted!.fromBillingCycle);
    const nextSchedule: PlanScheduleRecord = {
      ...schedule,
      version: schedule.version + 1,
      preferredDays: wanted!.preferredServiceDays,
      effectiveFromDate: first?.startDate ?? schedule.effectiveFromDate,
      updatedAt: now,
    };
    const next: CustomerPlanRecord = {
      ...settled,
      preferredServiceDays: wanted!.preferredServiceDays,
      visitWindow: { ...plan.visitWindow, preferredDays: wanted!.preferredServiceDays },
      scheduleVersion: nextSchedule.version,
      billingCycles: plan.billingCycles?.map((cycle) => ({ ...cycle, visitsByService: moved.get(cycle.billingCycle) ?? cycle.visitsByService })),
      updatedAt: now,
      version: plan.version + 1,
    };
    delete next.preferredServiceDay;
    await schedules.commit([
      schedules.planPut(next, plan.version),
      schedules.schedulePut(nextSchedule, { leaseToken: token }),
      schedules.revisionPut(revisionOf(nextSchedule, 'daysChanged', now)),
      schedules.outboxPut({
        entityType: 'CustomerPlanChangeOutbox',
        change: 'scheduleChanged',
        eventId: randomUUID(),
        idempotencyKey: customerPlanScheduleChangedIdempotencyKey(plan.planId, nextSchedule.version),
        correlationId: plan.planId,
        payload: {
          planId: plan.planId,
          customerId: plan.customerId,
          vendorId: plan.vendorId,
          ...(plan.location.communityId ? { communityId: plan.location.communityId } : {}),
          scheduleVersion: nextSchedule.version,
          preferredServiceDays: [...wanted!.preferredServiceDays],
          effectiveFromDate: nextSchedule.effectiveFromDate,
          aggregateVersion: next.version,
        },
      }, now),
    ]);
    if (result.blocked) {
      await this.exceptions.open(plan, PLAN_EXCEPTION_KIND.SCHEDULE_CHANGE_INCOMPLETE, {
        code: result.blocked.code,
        message: `Billing cycle ${result.blocked.billingCycle} and later stayed on the previous days: ${result.blocked.message}`,
        affectedFromDate: plan.billingCycles?.find((cycle) => cycle.billingCycle === result.blocked!.billingCycle)?.startDate,
      });
    } else {
      await this.exceptions.resolve(plan.planId, PLAN_EXCEPTION_KIND.SCHEDULE_CHANGE_INCOMPLETE);
    }
    recordCheckoutMetric(CHECKOUT_METRIC.PLAN_SCHEDULE_CHANGED);
    return { plan: next, schedule: nextSchedule };
  }

  private async recordFailure(planId: string, token: string, error: unknown): Promise<void> {
    recordCheckoutMetric(CHECKOUT_METRIC.GENERATION_FAILED);
    const code = (error as BookingError)?.code ?? (error as Error)?.name ?? 'UNKNOWN';
    this.logger.error({ event: 'visit_generation_failed', planId, code, error: error instanceof Error ? error.message : String(error) });
    try {
      const schedule = await this.deps.schedules.getSchedule(planId);
      if (schedule?.leaseToken !== token) return;
      const failures = (schedule.failures ?? 0) + 1;
      const delay = Math.min(RETRY_BASE_MS * 2 ** Math.min(failures - 1, 10), RETRY_MAX_MS);
      if (failures >= FAILURES_BEFORE_EXCEPTION) {
        const plan = await this.deps.plans.getPlan(planId);
        if (plan) {
          await this.exceptions.open(plan, PLAN_EXCEPTION_KIND.GENERATION_FAILED, {
            code,
            message: `Visits could not be created ${failures} times in a row`,
            affectedFromDate: addCalendarDays(schedule.generatedThroughDate, 1),
          });
        }
      }
      await this.deps.schedules.commit([this.deps.schedules.schedulePut({
        ...finished(schedule, this.nowIso(), new Date(this.deps.clock().getTime() + delay).toISOString()),
        lastGeneratedAt: schedule.lastGeneratedAt,
        failures,
        lastErrorCode: code,
      }, { leaseToken: token })]);
    } catch (secondary) {
      // The lease expires and the dispatcher's claim runs out, so the plan is picked up again regardless.
      this.logger.error({ event: 'visit_generation_failure_not_recorded', planId, error: secondary instanceof Error ? secondary.message : String(secondary) });
    }
  }

  // --- Dispatcher ------------------------------------------------------------------

  /** Scheduled: hands due plans to the queue. Reads only the due index, one bounded page per shard at a time. */
  async dispatchDue(): Promise<{ dispatched: number; failed: number }> {
    const { visitGeneration } = this.deps.config();
    const now = this.deps.clock();
    const queue = visitGeneration.queueUrl ? this.deps.queue?.() : undefined;
    const limit = queue ? visitGeneration.dispatchLimit : Math.min(visitGeneration.dispatchLimit, INLINE_LIMIT);
    const hiddenUntil = new Date(now.getTime() + CLAIM_MS).toISOString();
    let dispatched = 0;
    let failed = 0;
    const open = new Set(Array.from({ length: visitGeneration.shards }, (_, shard) => shard));
    while (open.size > 0 && dispatched < limit) {
      for (const shard of [...open]) {
        const size = Math.min(50, limit - dispatched);
        if (size <= 0) break;
        const due = await this.deps.schedules.listDue(shard, now.toISOString(), size);
        const claimed = (await Promise.all(due.map(async (item) => ((await this.deps.schedules.claimDue(item, hiddenUntil)) ? item : null))))
          .filter((item): item is NonNullable<typeof item> => item !== null);
        // Claimed rows leave the page, so the next read of this shard continues after them.
        if (due.length < size || claimed.length === 0) open.delete(shard);
        dispatched += claimed.length;
        if (claimed.length > 0) recordCheckoutMetric(CHECKOUT_METRIC.SCHEDULES_DUE, claimed.length);
        if (queue) {
          const messages = claimed.map((item) => ({
            schemaVersion: VISIT_GENERATION_MESSAGE_VERSION as typeof VISIT_GENERATION_MESSAGE_VERSION,
            planId: item.planId,
            dueAt: item.nextGenerationAt,
            correlationId: randomUUID(),
          }));
          failed += await queue.send(messages);
          continue;
        }
        for (const item of claimed) if (!(await this.runQuietly(item.planId))) failed += 1;
      }
    }
    if (dispatched > 0) {
      recordCheckoutMetric(CHECKOUT_METRIC.SCHEDULES_DISPATCHED, dispatched - failed);
      this.logger.info({ event: 'visit_generation_dispatched', dispatched, failed });
    }
    return { dispatched, failed };
  }

  private nowIso(): string {
    return this.deps.clock().toISOString();
  }
}

/** Ends a run: gives the lease back and stores when to look again. */
function finished(schedule: PlanScheduleRecord, now: string, next: string | undefined): PlanScheduleRecord {
  const { leaseToken: _token, leaseExpiresAt: _until, failures: _failures, lastErrorCode: _code, nextGenerationAt: _next, ...rest } = schedule;
  return { ...rest, ...(next ? { nextGenerationAt: next } : {}), lastGeneratedAt: now, updatedAt: now };
}

function lastCycleEnd(plan: CustomerPlanRecord): string | undefined {
  return plan.billingCycles?.map((cycle) => cycle.endDateExclusive).sort().pop();
}

function earliest(left: string | undefined, right: string): string {
  return left && left < right ? left : right;
}

/** Someone else wrote first. Both forms mean the same: read again and decide again. */
export function isContention(error: unknown): boolean {
  if (error instanceof ConditionalWriteConflictError) return true;
  const { name, CancellationReasons } = (error ?? {}) as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  if (name === 'TransactionConflictException') return true;
  return name === 'TransactionCanceledException' && (CancellationReasons ?? []).some((reason) => reason.Code === 'TransactionConflict');
}

function pause(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15 * 2 ** attempt + Math.floor(Math.random() * 25)));
}

let service: VisitGenerationService | undefined;

export function getVisitGenerationService(): VisitGenerationService {
  service ??= new VisitGenerationService({
    plans: getCustomerPlansRepository(),
    schedules: getPlanScheduleRepository(() => capacityV2Config().visitGeneration.shards),
    checkout: getPlanCheckoutRepository(),
    capacity: getCapacityReservationGateway(),
    config: capacityV2Config,
    clock: () => new Date(),
    queue: () => (queue ??= new SqsVisitGenerationQueue(capacityV2Config().visitGeneration.queueUrl)),
  });
  return service;
}

let queue: VisitGenerationQueue | undefined;
