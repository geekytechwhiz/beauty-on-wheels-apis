import { randomUUID } from 'node:crypto';

import type { CapacityQuote } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { isCivilDateString } from '../domain/calendar';
import type { CapacityPool } from '../domain/records';
import { planWithFewestCrews, type AllocationPlanResult, type PlannedOccurrence } from '../domain/allocation-planner';
import { checksumOf, manifestChecksum, occurrenceIdFor, sha256 } from '../domain/manifest';
import { parsePreferredWeekdays, serviceDayOptions, type RecurrencePlan } from '../domain/recurrence';
import { MANIFEST_SCHEMA_VERSION, MANIFEST_STATUS, RESERVATION_EXECUTION_MODE } from '../domain/reservation-constants';
import { CAPACITY_ERROR, CapacityReservationError, capacityError, type CapacityErrorCode } from '../domain/reservation-errors';
import type { AllocationManifest, AllocationManifestLine } from '../domain/reservation-records';
import {
  getCatalogRequirementsClient,
  type CatalogAllocationRequirements,
  type CatalogRequirementsClient,
} from '../integrations/catalog-requirements.client';
import {
  getCapacityReservationRepository,
  type CapacityReservationRepository,
} from '../repositories/capacity-reservation.repository';
import { buildPoolRecurrence, loadCommercialUsage, loadPoolBuckets, selectCandidatePools } from './allocation-candidates';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-allocation-planning', redactPII: true });

export const IDEMPOTENCY_SCOPE = {
  PREPARE: 'prepare',
  HOLD: 'hold',
  CONFIRM: 'confirm',
  RELEASE: 'release',
  EXTEND: 'extend',
  SUPPLY_FENCE: 'supplyFence',
} as const;

export interface PrepareAllocationInput {
  planId?: unknown;
  customerId?: unknown;
  communityId?: unknown;
  offeringId?: unknown;
  offeringRevision?: unknown;
  vehicleType?: unknown;
  visitWindowId?: unknown;
  planningStartDate?: unknown;
  autoRenew?: unknown;
  /** Customer-selected subset of the window's days. */
  preferredDays?: unknown;
  idempotencyKey?: unknown;
  correlationId?: unknown;
}

export function crewMinutesOf(occurrences: readonly PlannedOccurrence[]): number {
  return occurrences.reduce((sum, occurrence) => sum + occurrence.crewMinutes, 0);
}

export function requiredText(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `${field} is required`);
  }
  return value.trim();
}

export function optionalText(value: unknown, field: string, max = 200): string | undefined {
  return value === undefined || value === null ? undefined : requiredText(value, field, max);
}

export function assertReservationsEnabled(config: CapacityInventoryConfig): void {
  if (config.reservationMode !== RESERVATION_EXECUTION_MODE.NON_PRODUCTION && config.reservationMode !== RESERVATION_EXECUTION_MODE.SCOPED) {
    throw capacityError(CAPACITY_ERROR.RESERVATIONS_DISABLED, 'Capacity reservations are disabled in this environment');
  }
}

export type QuoteAllocationInput = Omit<PrepareAllocationInput, 'planId' | 'customerId' | 'idempotencyKey'>;

interface PlanningRequest {
  communityId: string;
  offeringId: string;
  vehicleType: string;
  visitWindowId: string;
  planningStartDate: string;
  offeringRevision?: number;
  autoRenew: boolean;
  preferredDays?: string[];
}

function planningRequest(input: QuoteAllocationInput): PlanningRequest {
  const planningStartDate = requiredText(input.planningStartDate, 'planningStartDate');
  if (!isCivilDateString(planningStartDate)) {
    throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'planningStartDate must be YYYY-MM-DD');
  }
  if (typeof input.autoRenew !== 'boolean') {
    throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'autoRenew must be a boolean');
  }
  if (input.offeringRevision !== undefined && (!Number.isInteger(input.offeringRevision) || (input.offeringRevision as number) < 1)) {
    throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'offeringRevision must be a positive integer');
  }
  const days = input.preferredDays;
  if (days !== undefined && (!Array.isArray(days) || days.length === 0 || days.length > 7 || days.some((day) => typeof day !== 'string'))) {
    throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'preferredDays must list 1 to 7 days');
  }
  return {
    communityId: requiredText(input.communityId, 'communityId'),
    offeringId: requiredText(input.offeringId, 'offeringId'),
    vehicleType: requiredText(input.vehicleType, 'vehicleType'),
    visitWindowId: requiredText(input.visitWindowId, 'visitWindowId'),
    planningStartDate,
    ...(input.offeringRevision !== undefined ? { offeringRevision: input.offeringRevision as number } : {}),
    autoRenew: input.autoRenew,
    ...(days !== undefined ? { preferredDays: days as string[] } : {}),
  };
}

/**
 * Keeps only the window days the customer chose. A day outside the window is refused, never ignored,
 * and so is a choice that leaves out a day the package itself fixes.
 */
function narrowToChosenDays(requirements: CatalogAllocationRequirements, chosen: readonly string[] | undefined): CatalogAllocationRequirements {
  if (!chosen) return requirements;
  const wanted = parsePreferredWeekdays(chosen);
  const offered = parsePreferredWeekdays(requirements.visitWindow.preferredDays);
  if ([...wanted].some((day) => !offered.has(day))) {
    throw capacityError(CAPACITY_ERROR.VISIT_WINDOW_NOT_SUPPORTED, 'The selected service day is not offered in this visit window', {
      offeredDays: requirements.visitWindow.preferredDays,
    });
  }
  const fixed = requirements.services.flatMap((service) => service.recurrence?.daysOfWeek ?? []);
  if (fixed.some((day) => !wanted.has([...parsePreferredWeekdays([day])][0]))) {
    throw capacityError(CAPACITY_ERROR.VISIT_WINDOW_NOT_SUPPORTED, `This package is always serviced on ${[...new Set(fixed)].join(', ')}`, {
      fixedDays: [...new Set(fixed)],
    });
  }
  const preferredDays = requirements.visitWindow.preferredDays.filter((day) => wanted.has([...parsePreferredWeekdays([day])][0]));
  return { ...requirements, visitWindow: { ...requirements.visitWindow, preferredDays } };
}

/** Capacity rejections that discovery may have advertised as feasible. */
const CAPACITY_REJECTIONS: ReadonlySet<CapacityErrorCode> = new Set<CapacityErrorCode>([
  CAPACITY_ERROR.CAPACITY_UNAVAILABLE,
  CAPACITY_ERROR.CAPACITY_HORIZON_INSUFFICIENT,
  CAPACITY_ERROR.ALLOCATION_SEARCH_EXHAUSTED,
]);

/** Best-effort feedback from checkout to discovery; never affects the checkout outcome. */
export interface CheckoutRejectionObserver {
  recordCheckoutRejection(requirements: CatalogAllocationRequirements, planningStartDate: string, autoRenew: boolean, code: string): Promise<unknown>;
}

const FAILURE_PRIORITY: readonly CapacityErrorCode[] = [
  CAPACITY_ERROR.ALLOCATION_SEARCH_EXHAUSTED,
  CAPACITY_ERROR.CAPACITY_HORIZON_INSUFFICIENT,
  CAPACITY_ERROR.CAPACITY_UNAVAILABLE,
  CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS,
  CAPACITY_ERROR.INVENTORY_GENERATION_IN_PROGRESS,
  CAPACITY_ERROR.INVENTORY_NOT_READY,
];

/**
 * Prepares an immutable, advisory allocation manifest for a plan. Nothing is
 * reserved here; a later hold re-validates every bucket transactionally.
 */
export class AllocationPlanningService {
  constructor(
    private readonly repository: CapacityReservationRepository = getCapacityReservationRepository(),
    private readonly catalog: CatalogRequirementsClient = getCatalogRequirementsClient(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    private readonly newId: () => string = randomUUID,
    private readonly rejectionObserver?: CheckoutRejectionObserver,
  ) {}

  async prepare(input: PrepareAllocationInput): Promise<AllocationManifest> {
    assertReservationsEnabled(this.config);
    const startedAt = this.clock.now().getTime();
    const request = {
      planId: requiredText(input.planId, 'planId'),
      customerId: requiredText(input.customerId, 'customerId'),
      ...planningRequest(input),
    };
    const idempotencyKey = requiredText(input.idempotencyKey, 'idempotencyKey');
    const correlationId = optionalText(input.correlationId, 'correlationId');
    const requestChecksum = checksumOf(request);
    const keyHash = sha256(idempotencyKey);

    const replay = await this.replay(keyHash, requestChecksum);
    if (replay) return replay;

    let resolved: CatalogAllocationRequirements | undefined;
    try {
      const requirements = await this.requirementsFor(request, correlationId);
      // A customer's single-day choice says nothing about the whole window, so it is not fed back to discovery.
      if (!request.preferredDays) resolved = requirements;
      const { requirements: planned, ...chosen } = await this.chooseDaysAndPool(requirements, request);
      const manifest = this.buildManifest({
        request,
        requirements: planned,
        chosen,
        requestChecksum,
        correlationId,
      });
      try {
        await this.repository.createManifest(manifest.header, manifest.lines, {
          scope: IDEMPOTENCY_SCOPE.PREPARE,
          keyHash,
          requestChecksum,
          resourceId: manifest.header.manifestId,
          createdAt: manifest.header.createdAt,
        });
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
        const raced = await this.replay(keyHash, requestChecksum);
        if (raced) return raced;
        throw error;
      }
      recordCapacityMetric(CAPACITY_METRIC.ALLOCATION_PLANNED);
      recordCapacityMetric(CAPACITY_METRIC.ALLOCATION_PLANNING_DURATION, this.clock.now().getTime() - startedAt, 'Milliseconds');
      logger.info({
        event: 'allocation_manifest_prepared',
        manifestId: manifest.header.manifestId,
        planId: request.planId,
        capacityPoolId: manifest.header.capacityPoolId,
        occurrences: manifest.header.totalServiceOccurrences,
        crewMinutes: manifest.header.totalCrewMinutes,
        correlationId,
      });
      return manifest.header;
    } catch (error) {
      if (error instanceof CapacityReservationError) {
        recordCapacityMetric(CAPACITY_METRIC.ALLOCATION_REJECTED);
        logger.info({ event: 'allocation_rejected', planId: request.planId, code: error.reservationCode, correlationId });
        if (resolved && this.rejectionObserver && CAPACITY_REJECTIONS.has(error.reservationCode)) {
          await this.rejectionObserver
            .recordCheckoutRejection(resolved, request.planningStartDate, request.autoRenew, error.reservationCode)
            .catch((observerError: unknown) =>
              logger.warn({
                event: 'allocation_rejection_feedback_failed',
                error: observerError instanceof Error ? observerError.message : String(observerError),
              }),
            );
        }
      }
      throw error;
    }
  }

  /**
   * Same pool selection, recurrence and bin-packing as `prepare`, but read-only.
   * The answer is advisory: the hold at checkout re-validates every bucket.
   */
  async quote(input: QuoteAllocationInput): Promise<CapacityQuote> {
    assertReservationsEnabled(this.config);
    const request = planningRequest(input);
    const offered = await this.requirementsFor(request, optionalText(input.correlationId, 'correlationId'));
    const { requirements, pool, recurrence, plan } = await this.chooseDaysAndPool(offered, request);
    const window = requirements.visitWindow;
    return {
      offeringId: request.offeringId,
      offeringRevision: requirements.packageRevision,
      visitWindow: {
        visitWindowId: window.visitWindowId,
        label: window.label,
        allDay: window.allDay,
        ...(window.startTime ? { startTime: window.startTime } : {}),
        ...(window.endTime ? { endTime: window.endTime } : {}),
        preferredDays: window.preferredDays,
      },
      timezone: pool.timezone,
      billingPeriod: recurrence.billingPeriod,
      autoRenew: request.autoRenew,
      planningStartDate: recurrence.planningStartDate,
      planningEndDateExclusive: recurrence.planningEndDateExclusive,
      billingCycles: recurrence.cycles.map(({ billingCycle, startDate, endDateExclusive }) => ({ billingCycle, startDate, endDateExclusive })),
      occurrences: plan.occurrences.map(({ billingCycle, cycleOccurrence, serviceId, serviceDate, durationMinutes }) => ({
        billingCycle,
        cycleOccurrence,
        serviceId,
        serviceDate,
        durationMinutes,
      })),
      totalServiceOccurrences: recurrence.totalServiceOccurrences,
    };
  }

  private async requirementsFor(request: PlanningRequest, correlationId?: string): Promise<CatalogAllocationRequirements> {
    const requirements = await this.catalog.resolve(
      {
        packageId: request.offeringId,
        communityId: request.communityId,
        vehicleType: request.vehicleType,
        visitWindowId: request.visitWindowId,
        ...(request.offeringRevision !== undefined ? { packageRevision: request.offeringRevision } : {}),
      },
      correlationId,
    );
    return narrowToChosenDays(requirements, request.preferredDays);
  }

  async getManifest(manifestId: unknown): Promise<{ manifest: AllocationManifest; lines: AllocationManifestLine[] }> {
    const id = requiredText(manifestId, 'manifestId');
    const manifest = await this.repository.getManifest(id);
    if (!manifest) throw capacityError(CAPACITY_ERROR.MANIFEST_NOT_FOUND, `Manifest ${id} not found`);
    const lines = await this.repository.listManifestLines(id);
    return { manifest, lines };
  }

  private async replay(keyHash: string, requestChecksum: string): Promise<AllocationManifest | null> {
    const existing = await this.repository.getIdempotency(IDEMPOTENCY_SCOPE.PREPARE, keyHash);
    if (!existing) return null;
    if (existing.requestChecksum !== requestChecksum) {
      throw capacityError(CAPACITY_ERROR.IDEMPOTENCY_CONFLICT, 'Idempotency key was used with a different request');
    }
    const manifest = await this.repository.getManifest(existing.resourceId);
    if (!manifest) throw capacityError(CAPACITY_ERROR.MANIFEST_NOT_FOUND, 'Manifest for idempotency key is missing');
    return manifest;
  }

  /** Without a customer choice, takes the best-spread days that have capacity; the caller shows them before payment. */
  private async chooseDaysAndPool(offered: CatalogAllocationRequirements, request: Pick<PlanningRequest, 'planningStartDate' | 'autoRenew'>) {
    let firstFailure: unknown;
    for (const preferredDays of serviceDayOptions(offered.services, offered.visitWindow.preferredDays)) {
      const requirements = { ...offered, visitWindow: { ...offered.visitWindow, preferredDays } };
      try {
        return { requirements, ...(await this.choosePool(requirements, request.planningStartDate, request.autoRenew)) };
      } catch (error) {
        if (!(error instanceof CapacityReservationError) || !CAPACITY_REJECTIONS.has(error.reservationCode)) throw error;
        firstFailure ??= error;
      }
    }
    throw firstFailure;
  }

  private async choosePool(
    requirements: CatalogAllocationRequirements,
    planningStartDate: string,
    autoRenew: boolean,
  ): Promise<{ pool: CapacityPool; recurrence: RecurrencePlan; plan: Extract<AllocationPlanResult, { ok: true }> }> {
    const { pools, failures } = await selectCandidatePools(this.repository, requirements, this.clock.now().toISOString());
    const successes: Array<{ pool: CapacityPool; recurrence: RecurrencePlan; plan: Extract<AllocationPlanResult, { ok: true }> }> = [];
    for (const pool of pools) {
      const recurrence = buildPoolRecurrence(requirements, pool, planningStartDate, autoRenew, this.clock.now(), this.config);
      const buckets = await loadPoolBuckets(this.repository, pool.capacityPoolId, recurrence, requirements.sales.capacityCommitmentIds);
      const plan = planWithFewestCrews({
        capacityPoolId: pool.capacityPoolId,
        offeringId: requirements.packageId,
        visitWindow: requirements.visitWindow,
        recurrence,
        buckets,
        commercialUsage: await loadCommercialUsage(this.repository, pool.capacityPoolId, buckets),
        ...(pool.coverageThrough ? { coverageThrough: pool.coverageThrough } : {}),
      });
      if (plan.ok) successes.push({ pool, recurrence, plan });
      else failures.push({ capacityPoolId: pool.capacityPoolId, code: plan.code, message: plan.message, details: plan.details });
    }
    if (successes.length > 0) {
      successes.sort((left, right) =>
        left.plan.distinctCrewCount !== right.plan.distinctCrewCount
          ? left.plan.distinctCrewCount - right.plan.distinctCrewCount
          : left.pool.capacityPoolId < right.pool.capacityPoolId
            ? -1
            : 1,
      );
      return successes[0];
    }
    if (failures.length === 0) {
      throw capacityError(CAPACITY_ERROR.OFFERING_NOT_SUPPORTED, 'No capacity pool serves this offering in the community');
    }
    const planningFailures = failures.filter((failure) => FAILURE_PRIORITY.includes(failure.code));
    const allUnavailable = planningFailures.length > 0 && planningFailures.every((failure) => failure.code === CAPACITY_ERROR.CAPACITY_UNAVAILABLE);
    const code = allUnavailable
      ? CAPACITY_ERROR.CAPACITY_UNAVAILABLE
      : (FAILURE_PRIORITY.find((candidate) => planningFailures.some((failure) => failure.code === candidate)) ?? failures[0].code);
    const representative = failures.find((failure) => failure.code === code) ?? failures[0];
    throw capacityError(code, representative.message, {
      pools: failures.map((failure) => ({ capacityPoolId: failure.capacityPoolId, code: failure.code, ...(failure.details ?? {}) })),
    });
  }

  private buildManifest(input: {
    request: {
      planId: string;
      customerId: string;
      communityId: string;
      offeringId: string;
      vehicleType: string;
      visitWindowId: string;
      planningStartDate: string;
      autoRenew: boolean;
    };
    requirements: CatalogAllocationRequirements;
    chosen: { pool: CapacityPool; recurrence: RecurrencePlan; plan: Extract<AllocationPlanResult, { ok: true }> };
    requestChecksum: string;
    correlationId?: string;
  }): { header: AllocationManifest; lines: AllocationManifestLine[] } {
    const manifestId = this.newId();
    const { pool, recurrence, plan } = input.chosen;
    const lines: AllocationManifestLine[] = plan.occurrences.map((occurrence: PlannedOccurrence, index) => {
      const ordinal = index + 1;
      return {
        manifestId,
        ordinal,
        allocationLineId: `${manifestId}#${ordinal}`,
        occurrenceId: occurrenceIdFor(input.request.planId, occurrence.serviceId, occurrence.serviceDate),
        billingCycle: occurrence.billingCycle,
        cycleOccurrence: occurrence.cycleOccurrence,
        serviceId: occurrence.serviceId,
        serviceDate: occurrence.serviceDate,
        visitWindowId: input.requirements.visitWindow.visitWindowId,
        vendorId: pool.vendorId,
        capacityPoolId: pool.capacityPoolId,
        crewResourceId: occurrence.crewId,
        requiredCrewMinutes: occurrence.crewMinutes,
        bucketAllocations: occurrence.parts,
      };
    });
    const window = input.requirements.visitWindow;
    const header: Omit<AllocationManifest, 'checksum'> = {
      manifestId,
      manifestVersion: 1,
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      status: MANIFEST_STATUS.PREPARED,
      planId: input.request.planId,
      customerId: input.request.customerId,
      communityId: input.request.communityId,
      offeringId: input.request.offeringId,
      offeringRevision: input.requirements.packageRevision,
      vehicleType: input.request.vehicleType,
      visitWindow: {
        visitWindowId: window.visitWindowId,
        label: window.label,
        allDay: window.allDay,
        ...(window.startTime ? { startTime: window.startTime } : {}),
        ...(window.endTime ? { endTime: window.endTime } : {}),
        preferredDays: window.preferredDays,
      },
      timezone: pool.timezone,
      billingPeriod: recurrence.billingPeriod,
      autoRenew: input.request.autoRenew,
      planningStartDate: recurrence.planningStartDate,
      planningEndDateExclusive: recurrence.planningEndDateExclusive,
      billingCycleCount: recurrence.cycles.length,
      billingCycles: recurrence.cycles.map((cycle) => ({
        billingCycle: cycle.billingCycle,
        startDate: cycle.startDate,
        endDateExclusive: cycle.endDateExclusive,
        serviceOccurrences: cycle.services.reduce((sum, service) => sum + service.occurrences, 0),
        crewMinutes: crewMinutesOf(plan.occurrences.filter((occurrence) => occurrence.billingCycle === cycle.billingCycle)),
      })),
      unplannedTrailingDays: recurrence.unplannedTrailingDays,
      services: input.requirements.services.map((service) => ({
        serviceId: service.serviceId,
        name: service.name,
        visitsPerPeriod: service.visitsPerPeriod,
        durationMinutes: service.durationMinutes,
        ...(service.requiredWorkers !== undefined ? { requiredWorkers: service.requiredWorkers } : {}),
        ...(service.recurrence ? { recurrence: service.recurrence } : {}),
      })),
      totalServiceOccurrences: recurrence.totalServiceOccurrences,
      totalCrewMinutes: crewMinutesOf(plan.occurrences),
      vendorId: pool.vendorId,
      capacityPoolId: pool.capacityPoolId,
      sourceInventoryRevision: pool.activeInventoryRevision,
      distinctCrewCount: plan.distinctCrewCount,
      lineCount: lines.length,
      requestChecksum: input.requestChecksum,
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      createdAt: this.clock.now().toISOString(),
    };
    return { header: { ...header, checksum: manifestChecksum(header, lines) }, lines };
  }
}

let service: AllocationPlanningService | undefined;

export function getAllocationPlanningService(): AllocationPlanningService {
  service ??= new AllocationPlanningService();
  return service;
}
