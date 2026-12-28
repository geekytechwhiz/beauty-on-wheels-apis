import { randomUUID } from 'node:crypto';

import { civilDateInTimezone, type GetPackageAvailabilityResponse, type PackageAvailabilityResult } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { z } from 'zod';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { addDays, eachMonth, isCivilDateString } from '../domain/calendar';
import { invalidationScopeOf, type InvalidationScope } from '../domain/availability-invalidation';
import { BLOCK_REASON, BUCKET_STATUS, INVENTORY_MODE } from '../domain/constants';
import type { CapacityPool } from '../domain/records';
import {
  AVAILABILITY_REASON,
  PACKAGE_AVAILABILITY_INVENTORY_MODE,
  PACKAGE_AVAILABILITY_LIMITS,
  PACKAGE_AVAILABILITY_SOURCE,
  PACKAGE_AVAILABILITY_STATUS,
  SUBSCRIPTION_COUNT_CLASSIFICATION,
  buildAvailabilityProfile,
  emptySignals,
  visitWindowTimezone,
  type AvailabilityEvaluation,
  type AvailabilityProfile,
  type AvailabilityReason,
  type PackageAvailabilityInventoryMode,
  type PackageAvailabilityRequirements,
  type PackageAvailabilityStatus,
  type PoolProvenance,
} from '../domain/package-availability';
import { CAPACITY_ERROR, CapacityReservationError, capacityError, type CapacityErrorCode } from '../domain/reservation-errors';
import { serviceDayOptions, type RecurrencePlan } from '../domain/recurrence';
import { countBestSelection, type CapacityCandidate } from '../domain/subscription-capacity';
import { RequirementsSchema } from '../integrations/catalog-requirements.client';
import {
  PUBLISH_OUTCOME,
  getPackageAvailabilityRepository,
  type AvailabilityFanOutTask,
  type PackageAvailabilityProjection,
  type PackageAvailabilityRepository,
  type ProjectionKey,
  type StoredAvailabilityResult,
} from '../repositories/package-availability.repository';
import { buildPoolRecurrence, loadCommercialUsage, loadPoolBuckets, selectCandidatePools } from './allocation-candidates';
import { requiredText } from './allocation-planning.service';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-package-availability', redactPII: true });

const RequestSchema = z.object({
  communityId: z.string().trim().min(1).max(200),
  autoRenew: z.boolean(),
  requestedStartDate: z.string().optional(),
  profiles: z
    .array(RequirementsSchema.extend({ services: RequirementsSchema.shape.services.max(PACKAGE_AVAILABILITY_LIMITS.MAX_SERVICES_PER_PROFILE) }))
    .min(1)
    .max(PACKAGE_AVAILABILITY_LIMITS.MAX_PROFILES_PER_REQUEST),
  maxOnDemandEvaluations: z.number().int().min(0).optional(),
  correlationId: z.string().max(200).optional(),
});

/** Recurrence rejections are properties of the package, not of inventory. */
const CONFIGURATION_FAILURES: ReadonlySet<CapacityErrorCode> = new Set<CapacityErrorCode>([
  CAPACITY_ERROR.VISIT_WINDOW_NOT_SUPPORTED,
  CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION,
  CAPACITY_ERROR.SERVICE_DURATION_NOT_CONFIGURED,
  CAPACITY_ERROR.RECURRENCE_INFEASIBLE,
  CAPACITY_ERROR.CAPACITY_HORIZON_INSUFFICIENT,
]);

const MAX_RECONCILE_PROFILES = 200;
const MAX_BACKOFF_MS = 15 * 60_000;
const BASE_BACKOFF_MS = 5_000;
/** Inline fan-out budget per stream invocation; the remainder becomes a durable task. */
const FANOUT_INLINE_BUDGET_MS = 20_000;
const FANOUT_WORKER_BUDGET_MS = 40_000;
const FANOUT_CONCURRENCY = 16;
const FANOUT_TASK_LEASE_MS = 60_000;
const FANOUT_TASK_RETENTION_DAYS = 7;
const FANOUT_TASKS_PER_RUN = 10;
const RECONCILE_SWEEP_COMMUNITIES = 25;
/** Used only when no pool record names the timezone; the one-day margin covers every UTC offset. */
const DEFAULT_FANOUT_TIMEZONE = 'UTC';
const VENDOR_VIEW_PROFILES = 100;

export interface MonotonicTimer {
  now(): number;
}

const systemTimer: MonotonicTimer = { now: () => performance.now() };

interface PreparedProfile {
  requirements: PackageAvailabilityRequirements;
  profile: AvailabilityProfile;
  key: ProjectionKey;
  lookup: string;
}

interface ProfileOutcome {
  status: PackageAvailabilityStatus;
  result?: StoredAvailabilityResult;
  source: (typeof PACKAGE_AVAILABILITY_SOURCE)[keyof typeof PACKAGE_AVAILABILITY_SOURCE];
  reasonCode?: AvailabilityReason;
  calculatedAt?: string;
}

/** A normalized stream change (plain images, no AttributeValues). */
export interface InventoryChange {
  sequenceNumber?: string;
  oldImage?: Record<string, unknown>;
  newImage?: Record<string, unknown>;
  /** Stream record creation time in epoch seconds, used to measure invalidation lag. */
  approximateCreationDateTime?: number;
}

export interface WorkRunSummary {
  claimed: number;
  published: number;
  stillDirty: number;
  dropped: number;
  failed: number;
  fanOutTasks?: number;
}

export interface InvalidationSummary {
  pools: number;
  invalidated: number;
  /** Communities whose fan-out did not finish inline and continues as a durable task. */
  deferred: number;
}

export interface ReconcileSweepSummary {
  communities: number;
  checked: number;
  drifted: number;
  republished: number;
  /** True when the sweep reached the end of the registry and wrapped around. */
  wrapped: boolean;
}

/** Runs `task` over `items` with at most `limit` in flight. */
async function forEachLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

function plusMs(base: Date, ms: number): string {
  return new Date(base.getTime() + ms).toISOString();
}

function resultEquals(left: StoredAvailabilityResult | undefined, right: StoredAvailabilityResult): boolean {
  return (
    !!left &&
    left.status === right.status &&
    left.availableSubscriptions === right.availableSubscriptions &&
    left.countClassification === right.countClassification
  );
}

/**
 * Advisory package availability: read-mostly projections over crew-minute
 * inventory, recomputed with the checkout planner and never reserving anything.
 */
export class PackageAvailabilityService {
  private readonly registeredCommunities = new Set<string>();

  constructor(
    private readonly repository: PackageAvailabilityRepository = getPackageAvailabilityRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    private readonly timer: MonotonicTimer = systemTimer,
    private readonly newId: () => string = randomUUID,
  ) {}

  // ---------------------------------------------------------------------------
  // Profiles
  // ---------------------------------------------------------------------------

  /** Default start is today in the visit window timezone, which is the date Booking checkout prepares with. */
  planningStartDateFor(requirements: PackageAvailabilityRequirements, requestedStartDate?: string): string {
    return requestedStartDate ?? civilDateInTimezone(this.clock.now(), visitWindowTimezone(requirements));
  }

  prepareProfile(requirements: PackageAvailabilityRequirements, autoRenew: boolean, requestedStartDate?: string): PreparedProfile {
    const planningStartDate = this.planningStartDateFor(requirements, requestedStartDate);
    const profile = buildAvailabilityProfile(requirements, planningStartDate, autoRenew, this.config.horizonMonths);
    const key: ProjectionKey = {
      communityId: profile.communityId,
      planningStartDate,
      packageId: profile.packageId,
      profileHash: profile.profileHash,
    };
    return { requirements, profile, key, lookup: this.repository.projectionLookupKey(key) };
  }

  private ttlFor(planningStartDate: string, now: Date): number {
    const anchor = Math.max(now.getTime(), Date.parse(`${planningStartDate}T00:00:00Z`));
    return Math.floor(anchor / 1000) + this.config.availabilityRetentionDays * 86_400;
  }

  private shell(prepared: PreparedProfile, now: Date): PackageAvailabilityProjection {
    const { profile, requirements } = prepared;
    const nowIso = now.toISOString();
    return {
      communityId: profile.communityId,
      packageId: profile.packageId,
      packageRevision: profile.packageRevision,
      visitWindowId: profile.visitWindowId,
      profileHash: profile.profileHash,
      planningStartDate: profile.planningStartDate,
      autoRenew: profile.autoRenew,
      horizonMonths: profile.horizonMonths,
      allocationPolicyVersion: profile.allocationPolicyVersion,
      vendorScope: profile.vendorScope,
      requirements,
      dependencyPoolIds: [],
      sourceWatermarks: {},
      projectionVersion: 0,
      invalidationSeq: 0,
      publishedInvalidationSeq: -1,
      attempts: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  // ---------------------------------------------------------------------------
  // Advisory evaluation (side-effect free)
  // ---------------------------------------------------------------------------

  /**
   * Counts additional complete subscriptions for one profile. Reads pools,
   * watermarks and buckets; writes nothing. Watermarks are read before buckets so
   * the recorded provenance can only be older than the inventory evaluated, which
   * makes a later freshness check conservative.
   */
  async evaluate(
    requirements: PackageAvailabilityRequirements,
    planningStartDate: string,
    autoRenew: boolean,
    deadlineAt: number = this.timer.now() + this.config.availabilityEvaluationBudgetMs,
  ): Promise<AvailabilityEvaluation> {
    const started = this.timer.now();
    const evaluationStartedAt = this.clock.now().toISOString();
    const finish = (partial: Omit<AvailabilityEvaluation, 'evaluationStartedAt' | 'durationMs' | 'evaluationLimit'>): AvailabilityEvaluation => {
      const durationMs = Math.round(this.timer.now() - started);
      recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_EVALUATION_DURATION, durationMs, 'Milliseconds');
      return { ...partial, evaluationLimit: this.config.availabilityEvaluationLimit, evaluationStartedAt, durationMs };
    };
    const base = { dependencyPoolIds: [] as string[], provenance: {} as Record<string, PoolProvenance>, signals: emptySignals(), plannerRuns: 0 };

    if (!isCivilDateString(planningStartDate)) {
      return finish({
        ...base,
        status: PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED,
        countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN,
        reasonCode: AVAILABILITY_REASON.START_DATE_NOT_PERMITTED,
        inventoryMode: PACKAGE_AVAILABILITY_INVENTORY_MODE.SHADOW,
      });
    }

    const { pools, failures } = await selectCandidatePools(this.repository, requirements, this.clock.now().toISOString());
    const dependencyPoolIds = [...new Set([...pools.map((pool) => pool.capacityPoolId), ...failures.map((failure) => failure.capacityPoolId)])].sort();
    const watermarks = await this.repository.batchGetWatermarks(dependencyPoolIds);
    const failedPools = failures.length > 0 ? await this.repository.batchGetPools(failures.map((failure) => failure.capacityPoolId)) : [];
    const allPools = [...pools, ...failedPools];
    const provenance: Record<string, PoolProvenance> = {};
    for (const pool of allPools) {
      provenance[pool.capacityPoolId] = { mutationVersion: watermarks.get(pool.capacityPoolId) ?? 0, inventoryRevision: pool.activeInventoryRevision };
    }
    const inventoryMode = this.inventoryModeOf(pools, failedPools);
    const context = { ...base, dependencyPoolIds, provenance, inventoryMode };

    // Booking derives "today" from the visit window timezone; a pool in another
    // timezone would plan on different civil dates, so neither a count nor sold out is trustworthy.
    const planningTimezone = visitWindowTimezone(requirements);
    if (pools.some((pool) => pool.timezone !== planningTimezone)) {
      recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_TIMEZONE_MISMATCH);
      logger.warn({
        event: 'package_availability_timezone_mismatch',
        communityId: requirements.sales.communityId,
        packageId: requirements.packageId,
        planningTimezone,
        poolTimezones: [...new Set(pools.map((pool) => pool.timezone))],
      });
      return finish({
        ...context,
        status: PACKAGE_AVAILABILITY_STATUS.UNKNOWN,
        countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN,
        reasonCode: AVAILABILITY_REASON.TIMEZONE_MISMATCH,
      });
    }

    // Until the customer chooses weekdays, every selection the package allows counts.
    let firstRecurrence: RecurrencePlan | undefined;
    const options = serviceDayOptions(requirements.services, requirements.visitWindow.preferredDays).map((preferredDays) => ({
      ...requirements,
      visitWindow: { ...requirements.visitWindow, preferredDays },
    }));
    const selections: CapacityCandidate[][] = options.map(() => []);
    for (const pool of pools) {
      let recurrences: RecurrencePlan[];
      try {
        recurrences = options.map((option) =>
          buildPoolRecurrence(option, pool, planningStartDate, autoRenew, this.clock.now(), this.config),
        );
      } catch (error) {
        if (!(error instanceof CapacityReservationError)) throw error;
        const startDate = error.reservationCode === CAPACITY_ERROR.START_DATE_NOT_PERMITTED;
        if (!startDate && !CONFIGURATION_FAILURES.has(error.reservationCode)) throw error;
        return finish({
          ...context,
          status: PACKAGE_AVAILABILITY_STATUS.NOT_SUPPORTED,
          countClassification: SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN,
          reasonCode: startDate ? AVAILABILITY_REASON.START_DATE_NOT_PERMITTED : AVAILABILITY_REASON.UNSUPPORTED_CONFIGURATION,
        });
      }
      firstRecurrence ??= recurrences[0];
      // The planning range does not depend on the weekdays, so each pool is read once.
      const buckets = await loadPoolBuckets(this.repository, pool.capacityPoolId, recurrences[0], requirements.sales.capacityCommitmentIds);
      const candidate = {
        capacityPoolId: pool.capacityPoolId,
        crewIds: [...new Set(buckets.map((bucket) => bucket.crewId))].sort(),
        buckets,
        commercialUsage: await loadCommercialUsage(this.repository, pool.capacityPoolId, buckets),
        ...(pool.coverageThrough ? { coverageThrough: pool.coverageThrough } : {}),
      };
      recurrences.forEach((recurrence, index) => selections[index].push({ ...candidate, recurrence }));
    }

    const counted = countBestSelection(selections, {
      offeringId: requirements.packageId,
      visitWindow: requirements.visitWindow,
      failures,
      evaluationLimit: this.config.availabilityEvaluationLimit,
      limitedThreshold: this.config.availabilityLimitedThreshold,
      budget: { now: () => this.timer.now(), deadlineAt, maxPlannerRuns: this.config.availabilityMaxPlannerRuns },
    });
    if (counted.reasonCode === AVAILABILITY_REASON.EVALUATION_BUDGET_EXHAUSTED) recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_BUDGET_EXHAUSTED);
    return finish({
      ...context,
      status: counted.status,
      ...(counted.availableSubscriptions !== undefined ? { availableSubscriptions: counted.availableSubscriptions } : {}),
      countClassification: counted.countClassification,
      ...(counted.upperBound !== undefined ? { upperBound: counted.upperBound } : {}),
      ...(counted.reasonCode ? { reasonCode: counted.reasonCode } : {}),
      ...(firstRecurrence ? { planningEndDateExclusive: firstRecurrence.planningEndDateExclusive } : {}),
      signals: counted.signals,
      plannerRuns: counted.plannerRuns,
    });
  }

  private inventoryModeOf(candidates: readonly CapacityPool[], failed: readonly CapacityPool[]): PackageAvailabilityInventoryMode {
    if (candidates.length > 0) return PACKAGE_AVAILABILITY_INVENTORY_MODE.SHADOW;
    if (failed.some((pool) => pool.inventoryMode === INVENTORY_MODE.SHADOW)) return PACKAGE_AVAILABILITY_INVENTORY_MODE.SHADOW;
    return PACKAGE_AVAILABILITY_INVENTORY_MODE.LEGACY;
  }

  private stored(evaluation: AvailabilityEvaluation): StoredAvailabilityResult {
    return {
      status: evaluation.status,
      ...(evaluation.availableSubscriptions !== undefined ? { availableSubscriptions: evaluation.availableSubscriptions } : {}),
      countClassification: evaluation.countClassification,
      evaluationLimit: evaluation.evaluationLimit,
      ...(evaluation.upperBound !== undefined ? { upperBound: evaluation.upperBound } : {}),
      ...(evaluation.reasonCode ? { reasonCode: evaluation.reasonCode } : {}),
      inventoryMode: evaluation.inventoryMode,
      ...(evaluation.planningEndDateExclusive ? { planningEndDateExclusive: evaluation.planningEndDateExclusive } : {}),
      signals: evaluation.signals,
    };
  }

  // ---------------------------------------------------------------------------
  // Freshness
  // ---------------------------------------------------------------------------

  /** Fresh = published, no pending invalidation, every dependency watermark unchanged, within the maximum age. */
  isFresh(projection: PackageAvailabilityProjection | undefined, watermarks: ReadonlyMap<string, number>, now: Date): boolean {
    if (!projection?.result || !projection.calculatedAt) return false;
    if (projection.publishedInvalidationSeq !== projection.invalidationSeq) return false;
    if (now.getTime() - Date.parse(projection.calculatedAt) > this.config.availabilityMaxAgeSeconds * 1000) return false;
    return projection.dependencyPoolIds.every(
      (poolId) => (watermarks.get(poolId) ?? 0) === (projection.sourceWatermarks[poolId]?.mutationVersion ?? 0),
    );
  }

  // ---------------------------------------------------------------------------
  // Batch read API
  // ---------------------------------------------------------------------------

  async getPackageAvailability(raw: unknown): Promise<GetPackageAvailabilityResponse> {
    const parsed = RequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Invalid package availability request', {
        issues: parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      });
    }
    const request = parsed.data;
    if (request.requestedStartDate !== undefined && !isCivilDateString(request.requestedStartDate)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'requestedStartDate must be YYYY-MM-DD');
    }
    if (request.profiles.some((profile) => profile.sales.communityId !== request.communityId)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Every profile must belong to the requested community');
    }
    const requestDeadline = this.timer.now() + this.config.availabilityRequestBudgetMs;
    const maxOnDemand = Math.min(request.maxOnDemandEvaluations ?? this.config.availabilityMaxOnDemandEvaluations, this.config.availabilityMaxOnDemandEvaluations);
    recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_REQUESTED, request.profiles.length);

    const prepared = request.profiles.map((requirements) => this.prepareProfile(requirements as PackageAvailabilityRequirements, request.autoRenew, request.requestedStartDate));
    const unique = new Map<string, PreparedProfile>();
    for (const item of prepared) if (!unique.has(item.lookup)) unique.set(item.lookup, item);

    const outcomes = new Map<string, ProfileOutcome>();
    let projections = new Map<string, PackageAvailabilityProjection>();
    let watermarks = new Map<string, number>();
    try {
      projections = await this.repository.batchGetProjections([...unique.values()].map((item) => item.key));
      watermarks = await this.repository.batchGetWatermarks([...projections.values()].flatMap((projection) => projection.dependencyPoolIds));
    } catch (error) {
      logger.warn({ event: 'package_availability_store_unavailable', error: error instanceof Error ? error.message : String(error), correlationId: request.correlationId });
      for (const item of unique.values()) {
        outcomes.set(item.lookup, { status: PACKAGE_AVAILABILITY_STATUS.UNKNOWN, source: PACKAGE_AVAILABILITY_SOURCE.NONE, reasonCode: AVAILABILITY_REASON.DEPENDENCY_UNAVAILABLE });
      }
      return this.respond(request.communityId, prepared, outcomes, 'closed');
    }

    let onDemand = 0;
    for (const item of unique.values()) {
      const now = this.clock.now();
      const projection = projections.get(item.lookup);
      try {
        if (projection && this.isFresh(projection, watermarks, now)) {
          recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_PROJECTION_HIT);
          const age = now.getTime() - Date.parse(projection.calculatedAt!);
          recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_PROJECTION_AGE, age, 'Milliseconds');
          if (age > this.config.availabilityTargetFreshnessSeconds * 1000 && !projection.workDueAt) {
            await this.repository.markDirty(item.key, now.toISOString(), now.toISOString(), false);
          }
          outcomes.set(item.lookup, {
            status: projection.result!.status,
            result: projection.result,
            source: PACKAGE_AVAILABILITY_SOURCE.PROJECTION,
            calculatedAt: projection.calculatedAt,
          });
          continue;
        }
        recordCapacityMetric(projection?.result ? CAPACITY_METRIC.AVAILABILITY_PROJECTION_STALE : CAPACITY_METRIC.AVAILABILITY_PROJECTION_MISS);
        if (onDemand < maxOnDemand && this.timer.now() < requestDeadline) {
          onDemand += 1;
          outcomes.set(item.lookup, await this.evaluateOnDemand(item, projection, requestDeadline));
          continue;
        }
        recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_BUDGET_EXHAUSTED);
        await this.queue(item, projection, now);
        outcomes.set(item.lookup, {
          status: projection?.result ? PACKAGE_AVAILABILITY_STATUS.INVENTORY_STALE : PACKAGE_AVAILABILITY_STATUS.UNKNOWN,
          source: PACKAGE_AVAILABILITY_SOURCE.NONE,
          reasonCode: projection?.result ? AVAILABILITY_REASON.PROJECTION_STALE : AVAILABILITY_REASON.PROJECTION_PENDING,
        });
      } catch (error) {
        recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_EVALUATION_FAILED);
        logger.warn({
          event: 'package_availability_profile_failed',
          packageId: item.profile.packageId,
          profileHash: item.profile.profileHash,
          error: error instanceof Error ? error.message : String(error),
          correlationId: request.correlationId,
        });
        outcomes.set(item.lookup, { status: PACKAGE_AVAILABILITY_STATUS.UNKNOWN, source: PACKAGE_AVAILABILITY_SOURCE.NONE, reasonCode: AVAILABILITY_REASON.EVALUATION_FAILED });
      }
    }
    return this.respond(request.communityId, prepared, outcomes, await this.salesEngineFor(request.communityId));
  }

  /** Unreadable registry means no sale permission; never a sold-out answer. */
  private async salesEngineFor(communityId: string): Promise<'legacy' | 'v2' | 'closed'> {
    try {
      return await this.repository.getCommunitySalesEngine(communityId);
    } catch (error) {
      logger.warn({ event: 'package_availability_sales_engine_unavailable', communityId, error: error instanceof Error ? error.message : String(error) });
      return 'closed';
    }
  }

  private async queue(item: PreparedProfile, projection: PackageAvailabilityProjection | undefined, now: Date): Promise<void> {
    if (projection) {
      await this.repository.markDirty(item.key, now.toISOString(), now.toISOString(), false);
      return;
    }
    if (await this.repository.registerProjection(this.shell(item, now), now.toISOString(), this.ttlFor(item.key.planningStartDate, now))) {
      await this.ensureCommunityRegistered(item.key.communityId);
    }
  }

  private async evaluateOnDemand(item: PreparedProfile, existing: PackageAvailabilityProjection | undefined, requestDeadline: number): Promise<ProfileOutcome> {
    const now = this.clock.now();
    let observedSeq = existing?.invalidationSeq;
    if (!existing) {
      // Queued with a lease-length delay: if this evaluation is interrupted the worker recovers it.
      const created = await this.repository.registerProjection(
        this.shell(item, now),
        plusMs(now, this.config.availabilityLeaseSeconds * 1000),
        this.ttlFor(item.key.planningStartDate, now),
      );
      observedSeq = created ? 0 : ((await this.repository.getProjection(item.key))?.invalidationSeq ?? 0);
      if (created) await this.ensureCommunityRegistered(item.key.communityId);
    }
    recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_ON_DEMAND);
    const deadline = Math.min(requestDeadline, this.timer.now() + this.config.availabilityEvaluationBudgetMs);
    const evaluation = await this.evaluate(item.requirements, item.key.planningStartDate, item.profile.autoRenew, deadline);
    const result = this.stored(evaluation);
    const calculatedAt = this.clock.now().toISOString();
    await this.repository.publish(item.key, {
      result,
      dependencyPoolIds: evaluation.dependencyPoolIds,
      sourceWatermarks: evaluation.provenance,
      evaluationStartedAt: evaluation.evaluationStartedAt,
      calculatedAt,
      observedSeq: observedSeq ?? 0,
      ttl: this.ttlFor(item.key.planningStartDate, this.clock.now()),
    });
    return { status: result.status, result, source: PACKAGE_AVAILABILITY_SOURCE.ON_DEMAND, calculatedAt };
  }

  private respond(
    communityId: string,
    prepared: readonly PreparedProfile[],
    outcomes: ReadonlyMap<string, ProfileOutcome>,
    salesEngine: 'legacy' | 'v2' | 'closed',
  ): GetPackageAvailabilityResponse {
    const v2 = salesEngine === 'v2';
    const results = prepared.map((item): PackageAvailabilityResult => {
      const outcome = outcomes.get(item.lookup) ?? {
        status: PACKAGE_AVAILABILITY_STATUS.UNKNOWN,
        source: PACKAGE_AVAILABILITY_SOURCE.NONE,
        reasonCode: AVAILABILITY_REASON.EVALUATION_FAILED,
      };
      const result = outcome.result;
      if (outcome.status === PACKAGE_AVAILABILITY_STATUS.UNKNOWN || outcome.status === PACKAGE_AVAILABILITY_STATUS.INVENTORY_STALE) {
        recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_UNKNOWN);
      }
      return {
        packageId: item.profile.packageId,
        packageRevision: item.profile.packageRevision,
        vehicleType: item.requirements.vehicleType,
        visitWindowId: item.profile.visitWindowId,
        availabilityProfileHash: item.profile.profileHash,
        planningStartDate: item.key.planningStartDate,
        ...(result?.planningEndDateExclusive ? { planningEndDateExclusive: result.planningEndDateExclusive } : {}),
        status: outcome.status,
        ...(result?.availableSubscriptions !== undefined ? { availableSubscriptions: result.availableSubscriptions } : {}),
        countClassification: result?.countClassification ?? SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN,
        evaluationLimit: result?.evaluationLimit ?? this.config.availabilityEvaluationLimit,
        inventoryMode: v2 ? PACKAGE_AVAILABILITY_INVENTORY_MODE.AUTHORITATIVE : (result?.inventoryMode ?? PACKAGE_AVAILABILITY_INVENTORY_MODE.SHADOW),
        // Permission to attempt checkout only while V2 sells this community; Booking's hold is the real gate.
        bookable: v2 && (outcome.status === PACKAGE_AVAILABILITY_STATUS.AVAILABLE || outcome.status === PACKAGE_AVAILABILITY_STATUS.LIMITED),
        source: outcome.source,
        ...((outcome.reasonCode ?? result?.reasonCode) ? { reasonCode: outcome.reasonCode ?? result?.reasonCode } : {}),
        ...(outcome.calculatedAt
          ? {
              calculatedAt: outcome.calculatedAt,
              freshUntil: new Date(Date.parse(outcome.calculatedAt) + this.config.availabilityMaxAgeSeconds * 1000).toISOString(),
            }
          : {}),
      };
    });
    return { communityId, results, salesEngine };
  }

  // ---------------------------------------------------------------------------
  // Invalidation (stream driven)
  // ---------------------------------------------------------------------------

  /**
   * One stream batch: each affected pool is invalidated once (coalescing). On
   * failure every change that touched inventory is returned for retry, so the
   * transport resumes from the earliest one; replays only queue recomputation.
   */
  async processInventoryChanges(changes: readonly InventoryChange[]): Promise<string[]> {
    const relevant: InventoryChange[] = [];
    const scopes: InvalidationScope[] = [];
    const failed: string[] = [];
    let skipped = 0;
    let oldestCreatedAt: number | undefined;
    for (const change of changes) {
      try {
        const scope = invalidationScopeOf(change.oldImage, change.newImage);
        if (!scope) {
          skipped += 1;
          continue;
        }
        scopes.push(scope);
        relevant.push(change);
        if (change.approximateCreationDateTime !== undefined) {
          oldestCreatedAt = Math.min(oldestCreatedAt ?? Number.POSITIVE_INFINITY, change.approximateCreationDateTime);
        }
      } catch (error) {
        logger.error({ event: 'package_availability_stream_record_invalid', error: error instanceof Error ? error.message : String(error) });
        if (change.sequenceNumber) failed.push(change.sequenceNumber);
      }
    }
    if (oldestCreatedAt !== undefined) {
      recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_STREAM_LAG, Math.max(0, this.clock.now().getTime() - oldestCreatedAt * 1000), 'Milliseconds');
    }
    if (skipped > 0) recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_INVALIDATION_SKIPPED, skipped);
    if (scopes.length === 0) return failed;
    const byPool = new Map<string, InvalidationScope>();
    for (const scope of scopes) {
      const merged = byPool.get(scope.capacityPoolId) ?? { capacityPoolId: scope.capacityPoolId, communityIds: [], vendorIds: [] };
      byPool.set(scope.capacityPoolId, {
        capacityPoolId: scope.capacityPoolId,
        communityIds: [...new Set([...merged.communityIds, ...scope.communityIds])],
        vendorIds: [...new Set([...merged.vendorIds, ...scope.vendorIds])],
      });
    }
    // Bucket images carry no community; a bare pool id resolves it from the pool record.
    const coalesced = [...byPool.values()].map((scope) =>
      scope.communityIds.length === 0 && scope.vendorIds.length === 0 ? scope.capacityPoolId : scope,
    );
    try {
      await this.invalidatePools(coalesced);
    } catch (error) {
      logger.error({ event: 'package_availability_invalidation_failed', pools: scopes.length, error: error instanceof Error ? error.message : String(error) });
      for (const change of relevant) if (change.sequenceNumber) failed.push(change.sequenceNumber);
    }
    return failed;
  }

  /**
   * Advances each pool's watermark, then queues every projection in each
   * affected community that could draw on the pool. Communities and vendors are
   * taken from the stream images as well as the current pool record, so a
   * removed pool or one that moved community still invalidates where it used to
   * sell. Fan-out pages through the whole community; if it cannot finish inside
   * the inline budget the remainder is persisted as a durable task. Idempotent:
   * a replay only bumps watermarks and invalidation counters again.
   */
  async invalidatePools(input: readonly (string | InvalidationScope)[], inlineBudgetMs = FANOUT_INLINE_BUDGET_MS): Promise<InvalidationSummary> {
    const scopes = input.map((entry): InvalidationScope => (typeof entry === 'string' ? { capacityPoolId: entry, communityIds: [], vendorIds: [] } : entry));
    const unique = [...new Set(scopes.map((scope) => scope.capacityPoolId))].sort();
    if (unique.length === 0) return { pools: 0, invalidated: 0, deferred: 0 };
    const now = this.clock.now();
    const nowIso = now.toISOString();
    for (const poolId of unique) await this.repository.bumpWatermark(poolId, nowIso);
    const pools = new Map((await this.repository.batchGetPools(unique)).map((pool) => [pool.capacityPoolId, pool]));

    const byCommunity = new Map<string, { vendors: Set<string>; anyVendor: boolean; timezone?: string }>();
    const target = (communityId: string) => {
      const entry = byCommunity.get(communityId) ?? { vendors: new Set<string>(), anyVendor: false };
      byCommunity.set(communityId, entry);
      return entry;
    };
    for (const scope of scopes) {
      const pool = pools.get(scope.capacityPoolId);
      const communities = new Set([...scope.communityIds, ...(pool ? [pool.communityId] : [])]);
      const vendors = [...scope.vendorIds, ...(pool ? [pool.vendorId] : [])];
      if (communities.size === 0) {
        // A bucket change for a pool that no longer exists and whose removal carried no image.
        recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_POOL_UNRESOLVED);
        logger.warn({ event: 'package_availability_pool_unresolved', capacityPoolId: scope.capacityPoolId });
        continue;
      }
      for (const communityId of communities) {
        const entry = target(communityId);
        if (vendors.length === 0) entry.anyVendor = true;
        for (const vendor of vendors) entry.vendors.add(vendor);
        if (pool && pool.communityId === communityId) entry.timezone ??= pool.timezone;
      }
    }

    const deadline = this.timer.now() + inlineBudgetMs;
    const dueAt = plusMs(now, this.config.availabilityDebounceSeconds * 1000);
    let invalidated = 0;
    let deferred = 0;
    for (const [communityId, entry] of [...byCommunity].sort(([left], [right]) => (left < right ? -1 : 1))) {
      // A day earlier than any timezone's "today" so no live projection is missed at a date boundary.
      const fromDate = addDays(civilDateInTimezone(now, entry.timezone ?? DEFAULT_FANOUT_TIMEZONE), -1);
      const vendorIds = entry.anyVendor ? [] : [...entry.vendors].sort();
      const progress = await this.fanOutCommunity(communityId, vendorIds, fromDate, dueAt, undefined, deadline);
      invalidated += progress.invalidated;
      if (progress.nextCursor) {
        deferred += 1;
        await this.deferFanOut(communityId, vendorIds, fromDate, progress.nextCursor, progress.invalidated);
      }
    }
    recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_INVALIDATED, invalidated);
    if (deferred > 0) recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_FANOUT_DEFERRED, deferred);
    return { pools: unique.length, invalidated, deferred };
  }

  /**
   * Marks dirty every projection of one community that the vendors could serve,
   * page by page from `cursor`, until done or the deadline passes. Returns the
   * cursor to resume from when it stopped early.
   */
  private async fanOutCommunity(
    communityId: string,
    vendorIds: readonly string[],
    fromDate: string,
    dueAt: string,
    cursor: string | undefined,
    deadline: number,
    onPage?: (nextCursor: string, invalidated: number) => Promise<boolean>,
  ): Promise<{ invalidated: number; nextCursor?: string; pages: number }> {
    const vendors = new Set(vendorIds);
    let invalidated = 0;
    let pages = 0;
    let next = cursor;
    do {
      const page = await this.repository.listCommunityProjectionsPage(communityId, fromDate, undefined, next);
      const matching = page.items.filter(
        (projection) => vendors.size === 0 || projection.vendorScope.length === 0 || projection.vendorScope.some((vendor) => vendors.has(vendor)),
      );
      const nowIso = this.clock.now().toISOString();
      await forEachLimited(matching, FANOUT_CONCURRENCY, async (projection) => {
        if (await this.repository.markDirty(projection, dueAt, nowIso, true)) invalidated += 1;
      });
      pages += 1;
      next = page.nextCursor;
      if (next && onPage && !(await onPage(next, invalidated))) return { invalidated, nextCursor: next, pages };
    } while (next && this.timer.now() < deadline);
    return { invalidated, pages, ...(next ? { nextCursor: next } : {}) };
  }

  private async deferFanOut(communityId: string, vendorIds: string[], fromDate: string, cursor: string, invalidated: number): Promise<void> {
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const task: AvailabilityFanOutTask = {
      taskId: this.newId(),
      communityId,
      vendorIds,
      fromDate,
      cursor,
      pagesProcessed: 0,
      invalidated,
      dueAt: nowIso,
      attempts: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await this.repository.createFanOutTask(task, Math.floor(now.getTime() / 1000) + FANOUT_TASK_RETENTION_DAYS * 86_400);
    logger.info({ event: 'package_availability_fanout_deferred', communityId, taskId: task.taskId, invalidated });
  }

  /** Finishes deferred fan-outs under leases, checkpointing the cursor after every page. */
  async processFanOutWork(maxDurationMs = FANOUT_WORKER_BUDGET_MS): Promise<number> {
    const deadline = this.timer.now() + maxDurationMs;
    const tasks = await this.repository.listDueFanOutTasks(this.clock.now().toISOString(), FANOUT_TASKS_PER_RUN);
    let completed = 0;
    for (const task of tasks) {
      if (this.timer.now() >= deadline) break;
      const now = this.clock.now();
      const token = this.newId();
      if (!(await this.repository.claimFanOutLease(task, token, now.toISOString(), plusMs(now, FANOUT_TASK_LEASE_MS)))) continue;
      try {
        const dueAt = plusMs(now, this.config.availabilityDebounceSeconds * 1000);
        let pagesProcessed = task.pagesProcessed;
        const progress = await this.fanOutCommunity(task.communityId, task.vendorIds, task.fromDate, dueAt, task.cursor, deadline, async (cursor, invalidated) => {
          pagesProcessed += 1;
          return this.repository.checkpointFanOut(task, token, { cursor, pagesProcessed, invalidated: task.invalidated + invalidated }, this.clock.now().toISOString());
        });
        if (progress.nextCursor) {
          // Budget or lease ran out mid-community: release the lease so the next run resumes from the checkpoint.
          await this.repository.recordFanOutFailure(task, token, 'budget exhausted; resuming from checkpoint', this.clock.now().toISOString(), this.clock.now().toISOString());
          continue;
        }
        await this.repository.completeFanOut(task, token);
        completed += 1;
        recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_FANOUT_COMPLETED);
      } catch (error) {
        const attempts = task.attempts + 1;
        const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
        const message = error instanceof Error ? error.message : String(error);
        await this.repository.recordFanOutFailure(task, token, message, plusMs(this.clock.now(), backoff), this.clock.now().toISOString());
        logger.error({ event: 'package_availability_fanout_failed', communityId: task.communityId, taskId: task.taskId, attempts, error: message });
      }
    }
    return completed;
  }

  /** Records a community in the reconciliation registry once per container lifetime. */
  private async ensureCommunityRegistered(communityId: string): Promise<void> {
    if (this.registeredCommunities.has(communityId)) return;
    try {
      await this.repository.registerCommunity(communityId, this.clock.now().toISOString());
      this.registeredCommunities.add(communityId);
    } catch (error) {
      // Retried when the next projection in this community is created.
      logger.warn({ event: 'package_availability_community_registration_failed', communityId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // ---------------------------------------------------------------------------
  // Durable recomputation worker
  // ---------------------------------------------------------------------------

  async processDueWork(maxDurationMs = 45_000): Promise<WorkRunSummary> {
    const startedAt = this.timer.now();
    const summary: WorkRunSummary = { claimed: 0, published: 0, stillDirty: 0, dropped: 0, failed: 0 };
    // Deferred invalidations first: they decide which projections are dirty at all.
    summary.fanOutTasks = await this.processFanOutWork(Math.floor(maxDurationMs / 2));
    const due = await this.repository.listDueWork(this.clock.now().toISOString(), this.config.availabilityWorkerBatchSize);
    recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_WORK_BACKLOG, due.length);
    for (const projection of due) {
      if (this.timer.now() - startedAt > maxDurationMs) break;
      const now = this.clock.now();
      const token = this.newId();
      const claimed = await this.repository.claimLease(projection, token, now.toISOString(), plusMs(now, this.config.availabilityLeaseSeconds * 1000));
      if (!claimed) continue;
      summary.claimed += 1;
      try {
        const evaluation = await this.evaluate(projection.requirements, projection.planningStartDate, projection.autoRenew);
        const result = this.stored(evaluation);
        const refreshOnly = projection.result !== undefined && projection.publishedInvalidationSeq === projection.invalidationSeq;
        if (refreshOnly && !resultEquals(projection.result, result)) {
          // Nothing invalidated this projection, yet the answer changed: an invalidation was missed.
          recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_DRIFT);
          logger.warn({ event: 'package_availability_drift', communityId: projection.communityId, packageId: projection.packageId, profileHash: projection.profileHash });
        }
        const outcome = await this.repository.publish(projection, {
          result,
          dependencyPoolIds: evaluation.dependencyPoolIds,
          sourceWatermarks: evaluation.provenance,
          evaluationStartedAt: evaluation.evaluationStartedAt,
          calculatedAt: this.clock.now().toISOString(),
          observedSeq: projection.invalidationSeq,
          leaseToken: token,
          ttl: this.ttlFor(projection.planningStartDate, this.clock.now()),
        });
        if (outcome === PUBLISH_OUTCOME.PUBLISHED) summary.published += 1;
        else if (outcome === PUBLISH_OUTCOME.PUBLISHED_STILL_DIRTY) summary.stillDirty += 1;
        else {
          summary.dropped += 1;
          recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_STALE_WORKER_DROPPED);
        }
        recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_RECOMPUTED);
      } catch (error) {
        summary.failed += 1;
        const attempts = projection.attempts + 1;
        const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
        const message = error instanceof Error ? error.message : String(error);
        await this.repository.recordFailure(projection, token, message, plusMs(this.clock.now(), backoff), this.clock.now().toISOString());
        recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_EVALUATION_FAILED);
        if (attempts >= this.config.availabilityMaxAttempts) recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_WORK_ABANDONED);
        logger.error({ event: 'package_availability_recompute_failed', communityId: projection.communityId, packageId: projection.packageId, attempts, error: message });
      }
    }
    return summary;
  }

  // ---------------------------------------------------------------------------
  // Reconciliation
  // ---------------------------------------------------------------------------

  /** Recomputes published projections of a community (optionally one pool's vendor) and republishes any that drifted. */
  async reconcile(input: { communityId?: unknown; capacityPoolId?: unknown }): Promise<{ checked: number; drifted: number; republished: number }> {
    let communityId: string;
    let vendorId: string | undefined;
    let timezone = 'UTC';
    if (input.capacityPoolId !== undefined) {
      const pool = await this.repository.getPool(requiredText(input.capacityPoolId, 'capacityPoolId'));
      if (!pool) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Unknown capacity pool');
      communityId = pool.communityId;
      vendorId = pool.vendorId;
      timezone = pool.timezone;
    } else {
      communityId = requiredText(input.communityId, 'communityId');
    }
    const now = this.clock.now();
    const fromDate = addDays(civilDateInTimezone(now, timezone), -1);
    const projections: PackageAvailabilityProjection[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.repository.listCommunityProjectionsPage(communityId, fromDate, undefined, cursor);
      projections.push(
        ...page.items.filter((projection) => projection.result && (!vendorId || projection.vendorScope.length === 0 || projection.vendorScope.includes(vendorId))),
      );
      cursor = page.nextCursor;
    } while (cursor && projections.length < MAX_RECONCILE_PROFILES);
    return this.reconcileProjections(projections.slice(0, MAX_RECONCILE_PROFILES));
  }

  private async reconcileProjections(projections: readonly PackageAvailabilityProjection[]): Promise<{ checked: number; drifted: number; republished: number }> {
    let drifted = 0;
    let republished = 0;
    for (const projection of projections) {
      const evaluation = await this.evaluate(projection.requirements, projection.planningStartDate, projection.autoRenew);
      const result = this.stored(evaluation);
      recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_RECONCILE_CHECKED);
      if (resultEquals(projection.result, result)) continue;
      drifted += 1;
      recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_DRIFT);
      logger.warn({ event: 'package_availability_reconcile_drift', communityId: projection.communityId, packageId: projection.packageId, profileHash: projection.profileHash });
      const outcome = await this.repository.publish(projection, {
        result,
        dependencyPoolIds: evaluation.dependencyPoolIds,
        sourceWatermarks: evaluation.provenance,
        evaluationStartedAt: evaluation.evaluationStartedAt,
        calculatedAt: this.clock.now().toISOString(),
        observedSeq: projection.invalidationSeq,
        ttl: this.ttlFor(projection.planningStartDate, this.clock.now()),
      });
      if (outcome === PUBLISH_OUTCOME.PUBLISHED || outcome === PUBLISH_OUTCOME.PUBLISHED_STILL_DIRTY) republished += 1;
    }
    return { checked: projections.length, drifted, republished };
  }

  /**
   * Scheduled, bounded reconciliation across every registered community. A
   * persisted cursor (community plus projection page) makes successive runs
   * continue where the last stopped, so large communities are covered over
   * several runs and a missed stream invalidation is eventually corrected.
   * The cursor is advanced optimistically; a concurrent sweep simply loses.
   */
  async reconcileSweep(maxDurationMs = 240_000): Promise<ReconcileSweepSummary> {
    const deadline = this.timer.now() + maxDurationMs;
    const summary: ReconcileSweepSummary = { communities: 0, checked: 0, drifted: 0, republished: 0, wrapped: false };
    const stored = await this.repository.getReconcileCursor();
    let version = stored?.version ?? null;
    const cursor = { ...(stored?.cursor ?? { sweeps: 0, updatedAt: this.clock.now().toISOString() }) };
    const save = async (): Promise<boolean> => {
      cursor.updatedAt = this.clock.now().toISOString();
      if (!(await this.repository.putReconcileCursor(cursor, version))) return false;
      version = (version ?? 0) + 1;
      return true;
    };

    while (this.timer.now() < deadline && summary.communities < RECONCILE_SWEEP_COMMUNITIES) {
      let communityId = cursor.communityId;
      if (!communityId) {
        [communityId] = await this.repository.listRegisteredCommunities(1, cursor.communityCursor);
        if (!communityId) {
          if (!cursor.communityCursor) break;
          // End of registry: start the next sweep from the beginning on the next run.
          cursor.communityCursor = undefined;
          cursor.sweeps += 1;
          summary.wrapped = true;
          await save();
          break;
        }
        cursor.communityId = communityId;
        cursor.projectionCursor = undefined;
      }
      const fromDate = addDays(civilDateInTimezone(this.clock.now(), DEFAULT_FANOUT_TIMEZONE), -1);
      const page = await this.repository.listCommunityProjectionsPage(communityId, fromDate, 50, cursor.projectionCursor);
      const result = await this.reconcileProjections(page.items.filter((projection) => projection.result));
      summary.checked += result.checked;
      summary.drifted += result.drifted;
      summary.republished += result.republished;
      if (page.nextCursor) {
        cursor.projectionCursor = page.nextCursor;
      } else {
        cursor.communityCursor = communityId;
        cursor.communityId = undefined;
        cursor.projectionCursor = undefined;
        summary.communities += 1;
      }
      if (!(await save())) {
        logger.info({ event: 'package_availability_reconcile_sweep_superseded' });
        break;
      }
    }
    logger.info({ event: 'package_availability_reconcile_sweep', ...summary });
    return summary;
  }

  // ---------------------------------------------------------------------------
  // Discovery vs checkout feedback
  // ---------------------------------------------------------------------------

  /**
   * Called when checkout preparation rejects for capacity. If discovery was
   * advertising the profile as available, that is a mismatch worth measuring;
   * the projection is invalidated so the next read recomputes it.
   */
  async recordCheckoutRejection(requirements: PackageAvailabilityRequirements, planningStartDate: string, autoRenew: boolean, code: string): Promise<boolean> {
    const prepared = this.prepareProfile(requirements, autoRenew, planningStartDate);
    const projection = await this.repository.getProjection(prepared.key);
    if (!projection?.result) return false;
    const advertised = projection.result.status === PACKAGE_AVAILABILITY_STATUS.AVAILABLE || projection.result.status === PACKAGE_AVAILABILITY_STATUS.LIMITED;
    const now = this.clock.now();
    await this.repository.markDirty(prepared.key, now.toISOString(), now.toISOString(), true);
    if (!advertised) return false;
    recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_CHECKOUT_MISMATCH);
    logger.warn({ event: 'package_availability_checkout_mismatch', packageId: requirements.packageId, profileHash: prepared.profile.profileHash, code });
    return true;
  }

  // ---------------------------------------------------------------------------
  // Partner / operations view
  // ---------------------------------------------------------------------------

  /**
   * Vendor-scoped operational view: the vendor's own crew-minute balances and the
   * discovery status of profiles its pools can serve. Counts of profiles shared
   * with other vendors are withheld so no vendor learns another's capacity.
   */
  async getVendorPackageAvailability(input: { vendorId?: unknown; capacityPoolId?: unknown; fromDate?: unknown; toDate?: unknown }) {
    const vendorId = requiredText(input.vendorId, 'vendorId');
    const now = this.clock.now();
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.repository.listPoolIdsForVendor(vendorId, 50, cursor);
      ids.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && ids.length < 200);
    let pools = await this.repository.batchGetPools(ids);
    if (input.capacityPoolId !== undefined) {
      const requested = requiredText(input.capacityPoolId, 'capacityPoolId');
      pools = pools.filter((pool) => pool.capacityPoolId === requested);
      if (pools.length === 0) throw capacityError(CAPACITY_ERROR.UNAUTHORIZED_CALLER, 'Capacity pool does not belong to this vendor');
    }
    const views = [];
    for (const pool of pools) {
      const today = civilDateInTimezone(now, pool.timezone);
      const from = input.fromDate === undefined ? today : requiredText(input.fromDate, 'fromDate');
      const to = input.toDate === undefined ? addDays(from, 13) : requiredText(input.toDate, 'toDate');
      if (!isCivilDateString(from) || !isCivilDateString(to) || to < from || to > addDays(from, this.config.maxQueryDays - 1)) {
        throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Date range must be YYYY-MM-DD and at most ${this.config.maxQueryDays} days`);
      }
      const totals = { sellableMinutes: 0, heldMinutes: 0, soldMinutes: 0, renewalReservedMinutes: 0, availableMinutes: 0, deficitMinutes: 0, salesBlockedMinutes: 0, supplyConflictMinutes: 0, pendingMigrationMinutes: 0, overcommittedBuckets: 0 };
      for (const month of eachMonth(from, to)) {
        for (const bucket of await this.repository.listBuckets(pool.capacityPoolId, month, from, to)) {
          if (bucket.retired && bucket.heldMinutes + bucket.soldMinutes === 0) continue;
          totals.sellableMinutes += bucket.sellableMinutes;
          totals.heldMinutes += bucket.heldMinutes;
          totals.soldMinutes += bucket.soldMinutes;
          totals.renewalReservedMinutes += bucket.renewalReservedMinutes ?? 0;
          totals.availableMinutes += bucket.availableMinutes;
          totals.deficitMinutes += bucket.deficitMinutes;
          if (bucket.status === BUCKET_STATUS.OVERCOMMITTED) totals.overcommittedBuckets += 1;
          if (bucket.status === BUCKET_STATUS.SALES_BLOCKED) {
            if (bucket.blockReasons.includes(BLOCK_REASON.PENDING_ALLOCATION_MIGRATION)) totals.pendingMigrationMinutes += bucket.sellableMinutes;
            else if (bucket.blockReasons.includes(BLOCK_REASON.SUPPLY_CONFLICT)) totals.supplyConflictMinutes += bucket.sellableMinutes;
            else totals.salesBlockedMinutes += bucket.sellableMinutes;
          }
        }
      }
      const watermarks = await this.repository.batchGetWatermarks([pool.capacityPoolId]);
      const visible: PackageAvailabilityProjection[] = [];
      let projectionCursor: string | undefined;
      do {
        const page = await this.repository.listCommunityProjectionsPage(pool.communityId, addDays(today, -1), undefined, projectionCursor);
        visible.push(...page.items.filter((projection) => projection.vendorScope.length === 0 || projection.vendorScope.includes(vendorId)));
        projectionCursor = page.nextCursor;
      } while (projectionCursor && visible.length < VENDOR_VIEW_PROFILES);
      const projections = visible
        .slice(0, VENDOR_VIEW_PROFILES)
        .map((projection) => {
          const exclusive = projection.vendorScope.length === 1 && projection.vendorScope[0] === vendorId;
          return {
            packageId: projection.packageId,
            packageRevision: projection.packageRevision,
            visitWindowId: projection.visitWindowId,
            planningStartDate: projection.planningStartDate,
            autoRenew: projection.autoRenew,
            status: projection.result?.status ?? PACKAGE_AVAILABILITY_STATUS.UNKNOWN,
            countClassification: projection.result?.countClassification ?? SUBSCRIPTION_COUNT_CLASSIFICATION.UNKNOWN,
            ...(exclusive && projection.result?.availableSubscriptions !== undefined ? { availableSubscriptions: projection.result.availableSubscriptions } : {}),
            sharedWithOtherVendors: !exclusive,
            fresh: this.isFresh(projection, watermarks, now),
            ...(projection.calculatedAt ? { calculatedAt: projection.calculatedAt } : {}),
          };
        });
      views.push({
        capacityPoolId: pool.capacityPoolId,
        communityId: pool.communityId,
        inventoryMode: pool.inventoryMode,
        activeInventoryRevision: pool.activeInventoryRevision,
        coverageThrough: pool.coverageThrough,
        range: { fromDate: from, toDate: to },
        totals,
        profiles: projections,
      });
    }
    return { vendorId, pools: views };
  }
}

let service: PackageAvailabilityService | undefined;

export function getPackageAvailabilityService(): PackageAvailabilityService {
  service ??= new PackageAvailabilityService();
  return service;
}
