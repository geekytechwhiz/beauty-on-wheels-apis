import { ConditionalWriteConflictError } from '@api-hub/utils';

import { CAPACITY_ENGINE, capacityV2Config, type CapacityV2Config } from '../configs/capacity-v2.config';
import { planTimezone } from '../domain/plan-renewal';
import {
  generationThrough,
  isRolling,
  occurrencesOf,
  planGeneration,
  revisionOf,
  scheduleIdFor,
  termsFromManifest,
  visitsByCycle,
  withVisitCounts,
} from '../domain/visit-generation';
import { addCalendarDays, calendarDateInTimeZone } from '../domain/vendor-package-visits';
import { getCapacityReservationGateway, type CapacityReservationGateway } from '../integrations/capacity-reservation.client';
import { getCustomerPlansRepository, type CustomerPlansRepository } from '../repositories/customer-plans.repository';
import { getPlanScheduleRepository, type PlanScheduleRepository } from '../repositories/plan-schedule.repository';
import type { PlanBillingCycle } from '../types/plan-renewal.types';
import type { CustomerPlanRecord } from '../types/customer-plan.types';
import { VISIT_GENERATION_STRATEGY, type PlanScheduleRecord } from '../types/plan-schedule.types';
import { getVisitGenerationService, type VisitGenerationService } from './visit-generation.service';

export type AdoptionOutcome = 'adopted' | 'wouldAdopt' | 'alreadyRolling' | 'notEligible' | 'needsReview' | 'raced';

export interface AdoptionReport {
  planId: string;
  communityId?: string;
  outcome: AdoptionOutcome;
  reason?: string;
  /** Visits already stored that match a reserved wash; all are kept as they are. */
  matchedVisits: number;
  /** Reserved washes inside the next days without a visit; the generator will write them. */
  missingVisits: number;
  /** Visits the generator would bring in line with their reservation. */
  repairs: number;
  mismatchedVisitIds: string[];
}

export interface PlanRollingAdoptionDependencies {
  plans: Pick<CustomerPlansRepository, 'getPlan' | 'listVisits'>;
  schedules: PlanScheduleRepository;
  capacity: Pick<CapacityReservationGateway, 'listAllocations' | 'getManifest'>;
  generation: Pick<VisitGenerationService, 'revert'>;
  config: () => CapacityV2Config;
  clock: () => Date;
}

/**
 * Hands a V2 plan whose visits were all written at purchase over to the rolling generator.
 * Every stored visit stays exactly as it is: the generator recognises them by occurrence and only
 * writes what later enters the horizon. A plan that contradicts its reservation is reported, not touched.
 */
export class PlanRollingAdoptionService {
  constructor(private readonly deps: PlanRollingAdoptionDependencies) {}

  /** Without `apply` nothing is written: the report says what the generator would do. */
  async adopt(planId: string, options: { apply: boolean }): Promise<AdoptionReport> {
    const plan = await this.deps.plans.getPlan(planId, { consistent: true });
    const report: AdoptionReport = {
      planId,
      ...(plan?.location?.communityId ? { communityId: plan.location.communityId } : {}),
      outcome: 'notEligible',
      matchedVisits: 0,
      missingVisits: 0,
      repairs: 0,
      mismatchedVisitIds: [],
    };
    if (!plan) return { ...report, reason: 'PLAN_NOT_FOUND' };
    if (isRolling(plan)) return { ...report, outcome: 'alreadyRolling' };
    if (plan.capacityEngine !== CAPACITY_ENGINE.V2) return { ...report, reason: 'LEGACY_ENGINE' };
    if (plan.paymentStatus !== 'PAID' || !plan.capacityReservationId || !plan.capacityManifestId) return { ...report, reason: 'NOT_PAID' };

    const { manifest } = await this.deps.capacity.getManifest(plan.capacityManifestId);
    const cycles = plan.billingCycles ?? cyclesOf(plan, manifest.billingCycles);
    if (!cycles) return { ...report, outcome: 'needsReview', reason: 'BILLING_CYCLES_UNKNOWN' };
    const visits = await this.deps.plans.listVisits(planId, { consistent: true });
    const allocations = await this.deps.capacity.listAllocations(plan.capacityReservationId);
    const occurrences = occurrencesOf(planId, allocations);

    const now = this.deps.clock().toISOString();
    const timezone = planTimezone(plan);
    const today = calendarDateInTimeZone(this.deps.clock(), timezone);
    const through = generationThrough(today, this.deps.config().visitGeneration.horizonDays);
    const previous = await this.deps.schedules.getSchedule(planId);
    const schedule: PlanScheduleRecord = {
      ...termsFromManifest(plan, manifest),
      scheduleId: scheduleIdFor(planId),
      planId,
      vendorId: plan.vendorId,
      timezone,
      version: (previous?.version ?? 0) + 1,
      effectiveFromDate: cycles[0].startDate,
      // Nothing is claimed yet: the first run compares everything and moves the cursor itself.
      generatedThroughDate: addCalendarDays(today, -1),
      nextGenerationAt: now,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    const work = planGeneration({ plan, schedule, occurrences, visits, reservationId: plan.capacityReservationId, today, through, now });
    const known = new Set(occurrences.map((item) => item.allocation.occurrenceId));
    Object.assign(report, {
      matchedVisits: visits.filter((visit) => visit.occurrenceId && known.has(visit.occurrenceId)).length - work.mismatched.length,
      missingVisits: work.create.length,
      repairs: work.update.length,
      mismatchedVisitIds: work.mismatched.map((visit) => visit.visitId),
    });
    if (work.mismatched.length > 0) return { ...report, outcome: 'needsReview', reason: 'VISITS_NOT_IN_RESERVATION' };
    if (work.waiting > 0) return { ...report, outcome: 'needsReview', reason: 'VISIT_BEING_MOVED' };
    if (!options.apply) return { ...report, outcome: 'wouldAdopt' };

    const active = occurrences.filter((item) => item.active).map((item) => item.allocation);
    const next: CustomerPlanRecord = {
      ...plan,
      generationStrategy: VISIT_GENERATION_STRATEGY.ROLLING_GENERATION_V2,
      scheduleVersion: schedule.version,
      billingCycles: withVisitCounts(cycles, visitsByCycle(active)),
      updatedAt: now,
      version: plan.version + 1,
    };
    try {
      await this.deps.schedules.commit([
        this.deps.schedules.planPut(next, plan.version),
        this.deps.schedules.schedulePut(schedule, previous ? { version: previous.version } : { absent: true }),
        this.deps.schedules.revisionPut(revisionOf(schedule, 'migration', now)),
      ]);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return { ...report, outcome: 'raced', reason: 'PLAN_CHANGED' };
      throw error;
    }
    return { ...report, outcome: 'adopted' };
  }

  /** Rollback of one plan: writes every reserved visit, then removes the marker. Nothing is deleted. */
  async revert(planId: string): Promise<{ planId: string; created: number }> {
    const result = await this.deps.generation.revert(planId);
    return { planId, created: result.created };
  }
}

/** Plans bought before cycle dates were stored: the purchase manifest has them, unless the plan was extended since. */
function cyclesOf(plan: CustomerPlanRecord, bought: PlanBillingCycle[]): PlanBillingCycle[] | undefined {
  if ((plan.billingCycleCount ?? bought.length) !== bought.length) return undefined;
  return bought.map(({ billingCycle, startDate, endDateExclusive }) => ({ billingCycle, startDate, endDateExclusive }));
}

let service: PlanRollingAdoptionService | undefined;

export function getPlanRollingAdoptionService(): PlanRollingAdoptionService {
  service ??= new PlanRollingAdoptionService({
    plans: getCustomerPlansRepository(),
    schedules: getPlanScheduleRepository(() => capacityV2Config().visitGeneration.shards),
    capacity: getCapacityReservationGateway(),
    generation: getVisitGenerationService(),
    config: capacityV2Config,
    clock: () => new Date(),
  });
  return service;
}
