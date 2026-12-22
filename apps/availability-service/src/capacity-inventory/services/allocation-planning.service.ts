import { randomUUID } from 'node:crypto';

import { civilDateInTimezone } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { addDays, eachMonth, isCivilDateString } from '../domain/calendar';
import { INVENTORY_MODE } from '../domain/constants';
import type { CapacityBucket } from '../domain/capacity-bucket';
import type { CapacityPool } from '../domain/records';
import { planAllocations, type AllocationPlanResult, type PlannedOccurrence } from '../domain/allocation-planner';
import { checksumOf, manifestChecksum, occurrenceIdFor, sha256 } from '../domain/manifest';
import { planRecurrence, type RecurrencePlan } from '../domain/recurrence';
import {
  MANIFEST_SCHEMA_VERSION,
  MANIFEST_STATUS,
  MAX_CANDIDATE_POOLS,
  MAX_MANIFEST_OCCURRENCES,
  RESERVATION_EXECUTION_MODE,
} from '../domain/reservation-constants';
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
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-allocation-planning', redactPII: true });

export const IDEMPOTENCY_SCOPE = {
  PREPARE: 'prepare',
  HOLD: 'hold',
  CONFIRM: 'confirm',
  RELEASE: 'release',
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
  idempotencyKey?: unknown;
  correlationId?: unknown;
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
  if (config.reservationMode !== RESERVATION_EXECUTION_MODE.NON_PRODUCTION) {
    throw capacityError(CAPACITY_ERROR.RESERVATIONS_DISABLED, 'Capacity reservations are disabled in this environment');
  }
}

interface PoolCandidateFailure {
  capacityPoolId: string;
  code: CapacityErrorCode;
  message: string;
  details?: Record<string, unknown>;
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
  ) {}

  async prepare(input: PrepareAllocationInput): Promise<AllocationManifest> {
    assertReservationsEnabled(this.config);
    const startedAt = this.clock.now().getTime();
    const request = {
      planId: requiredText(input.planId, 'planId'),
      customerId: requiredText(input.customerId, 'customerId'),
      communityId: requiredText(input.communityId, 'communityId'),
      offeringId: requiredText(input.offeringId, 'offeringId'),
      vehicleType: requiredText(input.vehicleType, 'vehicleType'),
      visitWindowId: requiredText(input.visitWindowId, 'visitWindowId'),
      planningStartDate: requiredText(input.planningStartDate, 'planningStartDate'),
      ...(input.offeringRevision !== undefined ? { offeringRevision: input.offeringRevision } : {}),
      autoRenew: input.autoRenew,
    };
    if (!isCivilDateString(request.planningStartDate)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'planningStartDate must be YYYY-MM-DD');
    }
    if (typeof request.autoRenew !== 'boolean') {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'autoRenew must be a boolean');
    }
    if (request.offeringRevision !== undefined && (!Number.isInteger(request.offeringRevision) || (request.offeringRevision as number) < 1)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'offeringRevision must be a positive integer');
    }
    const idempotencyKey = requiredText(input.idempotencyKey, 'idempotencyKey');
    const correlationId = optionalText(input.correlationId, 'correlationId');
    const requestChecksum = checksumOf(request);
    const keyHash = sha256(idempotencyKey);

    const replay = await this.replay(keyHash, requestChecksum);
    if (replay) return replay;

    try {
      const requirements = await this.catalog.resolve(
        {
          packageId: request.offeringId,
          communityId: request.communityId,
          vehicleType: request.vehicleType,
          visitWindowId: request.visitWindowId,
          ...(request.offeringRevision !== undefined ? { packageRevision: request.offeringRevision as number } : {}),
        },
        correlationId,
      );
      const chosen = await this.choosePool(requirements, request.planningStartDate, request.autoRenew);
      const manifest = this.buildManifest({
        request: { ...request, autoRenew: request.autoRenew },
        requirements,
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
      }
      throw error;
    }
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

  private async candidatePools(requirements: CatalogAllocationRequirements): Promise<{ pools: CapacityPool[]; failures: PoolCandidateFailure[] }> {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.repository.listPoolIdsForCommunity(requirements.sales.communityId, 50, cursor);
      ids.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && ids.length < 200);
    const vendors = new Set([...requirements.sales.fulfilmentVendorIds, ...(requirements.sales.vendorId ? [requirements.sales.vendorId] : [])]);
    const now = this.clock.now().toISOString();
    const failures: PoolCandidateFailure[] = [];
    const pools = (await this.repository.batchGetPools(ids)).filter((pool) => {
      if (vendors.size > 0 && !vendors.has(pool.vendorId)) return false;
      if (pool.inventoryMode !== INVENTORY_MODE.SHADOW) {
        failures.push({ capacityPoolId: pool.capacityPoolId, code: CAPACITY_ERROR.INVENTORY_NOT_READY, message: 'Pool is not a shadow inventory pool' });
        return false;
      }
      if (pool.activeInventoryRevision === 0) {
        failures.push({ capacityPoolId: pool.capacityPoolId, code: CAPACITY_ERROR.INVENTORY_NOT_READY, message: 'Pool has no published inventory' });
        return false;
      }
      if (pool.activeInventoryRevision !== pool.desiredInventoryRevision) {
        failures.push({
          capacityPoolId: pool.capacityPoolId,
          code: CAPACITY_ERROR.INVENTORY_GENERATION_IN_PROGRESS,
          message: 'Pool inventory is being regenerated',
        });
        return false;
      }
      if (pool.supplyFenceId && pool.supplyFenceExpiresAt && pool.supplyFenceExpiresAt >= now) {
        failures.push({ capacityPoolId: pool.capacityPoolId, code: CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS, message: 'Supply change in progress' });
        return false;
      }
      return true;
    });
    return { pools: pools.slice(0, MAX_CANDIDATE_POOLS), failures };
  }

  private async poolBuckets(pool: CapacityPool, from: string, toInclusive: string, commitmentIds: readonly string[]): Promise<CapacityBucket[]> {
    const buckets: CapacityBucket[] = [];
    for (const month of eachMonth(from, toInclusive)) {
      buckets.push(...(await this.repository.listBuckets(pool.capacityPoolId, month, from, toInclusive)));
    }
    if (commitmentIds.length === 0) return buckets;
    const allowed = new Set(commitmentIds);
    return buckets.filter((bucket) => allowed.has(bucket.commitmentId));
  }

  private async choosePool(
    requirements: CatalogAllocationRequirements,
    planningStartDate: string,
    autoRenew: boolean,
  ): Promise<{ pool: CapacityPool; recurrence: RecurrencePlan; plan: Extract<AllocationPlanResult, { ok: true }> }> {
    const { pools, failures } = await this.candidatePools(requirements);
    const successes: Array<{ pool: CapacityPool; recurrence: RecurrencePlan; plan: Extract<AllocationPlanResult, { ok: true }> }> = [];
    for (const pool of pools) {
      const recurrence = planRecurrence({
        billingPeriod: requirements.billingPeriod,
        autoRenew,
        planningStartDate,
        today: civilDateInTimezone(this.clock.now(), pool.timezone),
        maxFutureStartDays: this.config.maxFutureStartDays,
        horizonMonths: this.config.horizonMonths,
        services: requirements.services,
        preferredDays: requirements.visitWindow.preferredDays,
      });
      if (recurrence.totalServiceOccurrences > MAX_MANIFEST_OCCURRENCES) {
        throw capacityError(CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION, 'Plan exceeds the maximum number of reservable occurrences');
      }
      const buckets = await this.poolBuckets(
        pool,
        planningStartDate,
        addDays(recurrence.planningEndDateExclusive, -1),
        requirements.sales.capacityCommitmentIds,
      );
      const plan = planAllocations({
        capacityPoolId: pool.capacityPoolId,
        offeringId: requirements.packageId,
        visitWindow: requirements.visitWindow,
        recurrence,
        buckets,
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
        occurrenceId: occurrenceIdFor(input.request.planId, occurrence.serviceId, occurrence.billingCycle, occurrence.cycleOccurrence),
        billingCycle: occurrence.billingCycle,
        cycleOccurrence: occurrence.cycleOccurrence,
        serviceId: occurrence.serviceId,
        serviceDate: occurrence.serviceDate,
        visitWindowId: input.requirements.visitWindow.visitWindowId,
        vendorId: pool.vendorId,
        capacityPoolId: pool.capacityPoolId,
        crewResourceId: occurrence.crewId,
        requiredCrewMinutes: occurrence.durationMinutes,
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
        crewMinutes: cycle.crewMinutes,
      })),
      unplannedTrailingDays: recurrence.unplannedTrailingDays,
      services: input.requirements.services.map((service) => ({
        serviceId: service.serviceId,
        name: service.name,
        visitsPerPeriod: service.visitsPerPeriod,
        durationMinutes: service.durationMinutes,
      })),
      totalServiceOccurrences: recurrence.totalServiceOccurrences,
      totalCrewMinutes: recurrence.totalCrewMinutes,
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
