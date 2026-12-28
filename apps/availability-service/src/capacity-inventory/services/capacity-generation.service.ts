import { randomUUID } from 'node:crypto';

import { civilDateInTimezone, zonedTimeToUtcMs } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { STAFF_AVAILABILITY_STATUS } from '../../staff-availability/staff-availability';
import { getStaffAvailabilityRepository, type StaffAvailabilityRepository } from '../../staff-availability/staff-availability.repository';
import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { addDays, eachDate, eachMonth, intersectRanges, monthBounds, type DateRange } from '../domain/calendar';
import { reconcileDate, type BucketChange, type CapacityBucket } from '../domain/capacity-bucket';
import { parseBlockBoundaries, planDate, staffDateKey, type PoolContribution } from '../domain/capacity-plan';
import {
  BUCKET_WRITE_BATCH,
  CONFLICT_KIND,
  CONTRIBUTOR_STATUS,
  GENERATION_STATUS,
  MAX_ACTIVE_CONTRIBUTORS_PER_POOL,
  TERMINAL_GENERATION_STATUSES,
  type GenerationStatus,
} from '../domain/constants';
import { validateStoredDate } from '../domain/generation-validation';
import { generationRange, inventoryHorizon } from '../domain/horizon';
import type {
  CapacityCommitmentState,
  CapacityGenerationJob,
  CapacityPool,
  CapacityPoolContributor,
} from '../domain/records';
import {
  getCapacityInventoryRepository,
  type CapacityInventoryRepository,
  type TransactAction,
} from '../repositories/capacity-inventory.repository';
import { CapacityConflictRecorder } from './capacity-conflicts';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

export type StaffAbsenceReader = Pick<StaffAvailabilityRepository, 'listVendorRange'>;

const logger = createLogger({ service: 'availability-capacity-generation', redactPII: true });

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export type GenerationOutcome =
  | 'ready'
  | 'yielded'
  | 'superseded'
  | 'leaseUnavailable'
  | 'failedRetryable'
  | 'failedPermanent'
  | 'alreadyTerminal'
  | 'notFound';

export interface GenerationRunResult {
  capacityPoolId: string;
  revision: number;
  outcome: GenerationOutcome;
  bucketsWritten: number;
}

/** Fencing failures: the work is no longer ours to finish. */
class SupersededError extends Error {}
class LeaseLostError extends Error {}
/** Permanent problems in inputs that retrying cannot fix. */
class PermanentGenerationError extends Error {
  constructor(
    message: string,
    readonly conflictKind: (typeof CONFLICT_KIND)[keyof typeof CONFLICT_KIND],
    readonly issues: string[] = [],
  ) {
    super(message);
  }
}

interface LoadedInputs {
  contributions: PoolContribution[];
  contributors: CapacityPoolContributor[];
  bufferPercentByCommitment: Map<string, number>;
  cancelledCommitmentIds: Set<string>;
  /** `staffDateKey` values of declared absences. */
  unavailableStaff: ReadonlySet<string>;
}

function backoffMs(attempt: number): number {
  return Math.min(15 * 60_000, 30_000 * 2 ** Math.max(0, attempt - 1));
}

export class CapacityGenerationService {
  private readonly conflicts: CapacityConflictRecorder;

  constructor(
    private readonly repository: CapacityInventoryRepository = getCapacityInventoryRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    private readonly staffAvailability: StaffAbsenceReader = getStaffAvailabilityRepository(),
  ) {
    this.conflicts = new CapacityConflictRecorder(repository);
  }

  /**
   * Builds the writes that ask for a new inventory revision. The pool write is
   * conditioned on the pool version so concurrent requests serialize; callers
   * add their own state writes to the same transaction.
   */
  buildGenerationRequest(
    pool: CapacityPool,
    input: { reason: string; sourceVersions?: Record<string, number>; correlationId?: string },
  ): { pool: CapacityPool; job: CapacityGenerationJob; actions: TransactAction[] } {
    const now = this.clock.now().toISOString();
    const revision = pool.desiredInventoryRevision + 1;
    const nextPool: CapacityPool = {
      ...pool,
      inventoryMode: this.config.inventoryMode,
      desiredInventoryRevision: revision,
      generationStatus: GENERATION_STATUS.PENDING,
      version: pool.version + 1,
      updatedAt: now,
    };
    const job: CapacityGenerationJob = {
      capacityPoolId: pool.capacityPoolId,
      revision,
      status: GENERATION_STATUS.PENDING,
      reason: input.reason,
      sourceVersions: input.sourceVersions ?? {},
      attempts: 0,
      nextAttemptAt: now,
      bucketsWritten: 0,
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    return {
      pool: nextPool,
      job,
      actions: [this.repository.poolPutAction(nextPool, pool.version), this.repository.jobPutAction(job, null)],
    };
  }

  /** Requests a revision with no other state change (horizon extension, reconciliation). */
  async requestGeneration(
    capacityPoolId: string,
    reason: string,
    correlationId?: string,
  ): Promise<CapacityGenerationJob | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pool = await this.repository.getPool(capacityPoolId);
      if (!pool) return null;
      const request = this.buildGenerationRequest(pool, { reason, correlationId });
      try {
        await this.repository.transact(request.actions);
        return request.job;
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    throw new Error(`Could not request generation for pool ${capacityPoolId} after concurrent updates`);
  }

  /** Runs (or resumes) one revision until it publishes, yields at the time budget, or stops. */
  async run(capacityPoolId: string, revision: number, timeBudgetMs = this.config.generationTimeBudgetMs): Promise<GenerationRunResult> {
    const deadline = this.clock.now().getTime() + timeBudgetMs;
    const result = (outcome: GenerationOutcome, bucketsWritten = 0): GenerationRunResult => ({
      capacityPoolId,
      revision,
      outcome,
      bucketsWritten,
    });

    let job = await this.repository.getJob(capacityPoolId, revision);
    if (!job) return result('notFound');
    if (TERMINAL_GENERATION_STATUSES.includes(job.status)) return result('alreadyTerminal');

    let pool = await this.repository.getPool(capacityPoolId);
    if (!pool) return result('notFound');
    if (pool.desiredInventoryRevision > revision) {
      await this.finishJob(job, GENERATION_STATUS.SUPERSEDED);
      recordCapacityMetric(CAPACITY_METRIC.GENERATION_SUPERSEDED);
      return result('superseded');
    }

    if (job.attempts >= this.config.generationMaxAttempts) {
      await this.failPermanently(pool, job, 'maximum generation attempts exhausted', CONFLICT_KIND.GENERATION_FAILED, []);
      return result('failedPermanent');
    }

    const leased = await this.acquireLease(job, pool);
    if (!leased) return result('leaseUnavailable');
    job = leased;
    if (job.attempts === 1) recordCapacityMetric(CAPACITY_METRIC.GENERATION_STARTED);

    let bucketsWritten = 0;
    try {
      const range: DateRange = { from: job.rangeFrom as string, to: job.rangeTo as string };
      const supply = await this.loadInputs(pool);
      if (!job.unavailableStaff && supply.contributions.some((item) => item.supply.workforce)) {
        job = await this.saveJob(job, { unavailableStaff: await this.absences(pool.vendorId, range) });
      }
      const inputs: LoadedInputs = { ...supply, unavailableStaff: new Set(job.unavailableStaff ?? []) };
      const boundaries = parseBlockBoundaries(pool.blockBoundaries.join(','));
      const completed = new Set((await this.repository.listChunks(capacityPoolId, revision)).map((chunk) => chunk.month));

      if (job.status === GENERATION_STATUS.GENERATING) {
        for (const month of eachMonth(range.from, range.to)) {
          if (completed.has(month)) continue;
          if (this.clock.now().getTime() >= deadline) {
            await this.releaseLease(job, GENERATION_STATUS.GENERATING, this.clock.now().toISOString());
            return result('yielded', bucketsWritten);
          }
          bucketsWritten += await this.generateMonth(pool, job, month, range, inputs, boundaries);
        }
        job = await this.saveJob(job, { status: GENERATION_STATUS.VALIDATING, bucketsWritten: job.bucketsWritten + bucketsWritten });
      }

      const issues = await this.validate(pool, range, inputs, boundaries);
      if (issues.length > 0) {
        throw new PermanentGenerationError('generated inventory failed read-back validation', CONFLICT_KIND.GENERATION_FAILED, issues);
      }

      pool = await this.publish(pool.capacityPoolId, job, range, inputs);
      const durationMs = this.clock.now().getTime() - Date.parse(job.createdAt);
      recordCapacityMetric(CAPACITY_METRIC.GENERATION_COMPLETED);
      recordCapacityMetric(CAPACITY_METRIC.GENERATION_DURATION, Math.max(0, durationMs), 'Milliseconds');
      logger.info({
        event: 'capacity_generation_published',
        capacityPoolId,
        revision,
        coverageFrom: pool.coverageFrom,
        coverageThrough: pool.coverageThrough,
        durationMs,
      });
      return result('ready', bucketsWritten);
    } catch (error) {
      if (error instanceof SupersededError) {
        await this.finishJob(job, GENERATION_STATUS.SUPERSEDED).catch(() => undefined);
        recordCapacityMetric(CAPACITY_METRIC.GENERATION_SUPERSEDED);
        return result('superseded', bucketsWritten);
      }
      if (error instanceof LeaseLostError) {
        return result('leaseUnavailable', bucketsWritten);
      }
      const current = (await this.repository.getPool(capacityPoolId)) ?? pool;
      if (error instanceof PermanentGenerationError) {
        await this.failPermanently(current, job, error.message, error.conflictKind, error.issues);
        return result('failedPermanent', bucketsWritten);
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.error({ event: 'capacity_generation_failed', capacityPoolId, revision, attempt: job.attempts, error: message });
      recordCapacityMetric(CAPACITY_METRIC.GENERATION_FAILED);
      if (job.attempts >= this.config.generationMaxAttempts) {
        await this.failPermanently(current, job, message, CONFLICT_KIND.GENERATION_FAILED, []);
        return result('failedPermanent', bucketsWritten);
      }
      const nextAttemptAt = new Date(this.clock.now().getTime() + backoffMs(job.attempts)).toISOString();
      await this.releaseLease(job, GENERATION_STATUS.FAILED_RETRYABLE, nextAttemptAt, message).catch(() => undefined);
      return result('failedRetryable', bucketsWritten);
    }
  }

  // ---------------------------------------------------------------------------

  private async acquireLease(job: CapacityGenerationJob, pool: CapacityPool): Promise<CapacityGenerationJob | null> {
    const now = this.clock.now();
    if (job.leaseToken && job.leaseExpiresAt && Date.parse(job.leaseExpiresAt) > now.getTime()) return null;
    let rangeFrom = job.rangeFrom;
    let rangeTo = job.rangeTo;
    if (!rangeFrom || !rangeTo) {
      const range = generationRange(this.todayIn(pool), this.policy(), pool.coverageThrough);
      rangeFrom = range.from;
      rangeTo = range.to;
    }
    const status =
      job.status === GENERATION_STATUS.VALIDATING ? GENERATION_STATUS.VALIDATING : GENERATION_STATUS.GENERATING;
    try {
      return await this.saveJob(job, {
        status,
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(now.getTime() + this.config.generationLeaseSeconds * 1000).toISOString(),
        attempts: job.attempts + 1,
        startedAt: job.startedAt ?? now.toISOString(),
        rangeFrom,
        rangeTo,
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return null;
      throw error;
    }
  }

  private async saveJob(
    job: CapacityGenerationJob,
    patch: Partial<CapacityGenerationJob>,
    remove: ReadonlyArray<keyof CapacityGenerationJob> = [],
  ): Promise<CapacityGenerationJob> {
    const next: CapacityGenerationJob = {
      ...job,
      ...patch,
      version: job.version + 1,
      updatedAt: this.clock.now().toISOString(),
    };
    for (const field of remove) delete next[field];
    await this.repository.transact([this.repository.jobPutAction(next, job.version)]);
    return next;
  }

  private async releaseLease(
    job: CapacityGenerationJob,
    status: GenerationStatus,
    nextAttemptAt: string,
    lastError?: string,
  ): Promise<void> {
    await this.saveJob(
      job,
      { status, nextAttemptAt, ...(lastError ? { lastError: lastError.slice(0, 500) } : {}) },
      ['leaseToken', 'leaseExpiresAt'],
    );
  }

  private async finishJob(job: CapacityGenerationJob, status: GenerationStatus): Promise<void> {
    const latest = await this.repository.getJob(job.capacityPoolId, job.revision);
    if (!latest || TERMINAL_GENERATION_STATUSES.includes(latest.status)) return;
    try {
      await this.saveJob(latest, { status, completedAt: this.clock.now().toISOString() }, ['leaseToken', 'leaseExpiresAt']);
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
    }
  }

  private async failPermanently(
    pool: CapacityPool,
    job: CapacityGenerationJob,
    message: string,
    kind: (typeof CONFLICT_KIND)[keyof typeof CONFLICT_KIND],
    issues: string[],
  ): Promise<void> {
    const now = this.clock.now().toISOString();
    const latest = (await this.repository.getJob(job.capacityPoolId, job.revision)) ?? job;
    if (!TERMINAL_GENERATION_STATUSES.includes(latest.status)) {
      await this.saveJob(
        latest,
        {
          status: GENERATION_STATUS.FAILED_PERMANENT,
          lastError: message.slice(0, 500),
          validationIssues: issues.slice(0, 50),
          completedAt: now,
        },
        ['leaseToken', 'leaseExpiresAt'],
      ).catch((error) => {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      });
    }
    if (pool.desiredInventoryRevision === job.revision) {
      try {
        await this.repository.transact([
          this.repository.poolPutAction(
            { ...pool, generationStatus: GENERATION_STATUS.FAILED_PERMANENT, version: pool.version + 1, updatedAt: now },
            pool.version,
          ),
        ]);
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    await this.conflicts.open(
      {
        capacityPoolId: pool.capacityPoolId,
        kind,
        details: { revision: job.revision, error: message.slice(0, 200), issueCount: issues.length },
      },
      now,
    );
    recordCapacityMetric(CAPACITY_METRIC.GENERATION_FAILED);
    logger.error({
      event: 'capacity_generation_failed_permanently',
      capacityPoolId: pool.capacityPoolId,
      revision: job.revision,
      error: message,
      issues: issues.slice(0, 20),
    });
  }

  private policy() {
    return { horizonMonths: this.config.horizonMonths, maxFutureStartDays: this.config.maxFutureStartDays };
  }

  private todayIn(pool: Pick<CapacityPool, 'timezone'>): string {
    return civilDateInTimezone(this.clock.now(), pool.timezone);
  }

  /** Declared absences are owned by staff availability; anything not declared unavailable counts as available. */
  private async absences(vendorId: string, range: DateRange): Promise<string[]> {
    const records = await this.staffAvailability.listVendorRange(vendorId, range.from, range.to);
    return records
      .filter((record) => record.vendorId === vendorId && record.status === STAFF_AVAILABILITY_STATUS.UNAVAILABLE)
      .map((record) => staffDateKey(record.date, record.staffId))
      .sort();
  }

  private async loadInputs(pool: CapacityPool): Promise<Omit<LoadedInputs, 'unavailableStaff'>> {
    const contributors = (await this.repository.listContributors(pool.capacityPoolId)).filter(
      (contributor) => contributor.desiredVersion > 0,
    );
    const active = contributors.filter((contributor) => contributor.status === CONTRIBUTOR_STATUS.ACTIVE);
    if (active.length > MAX_ACTIVE_CONTRIBUTORS_PER_POOL) {
      throw new PermanentGenerationError(
        `pool has ${active.length} active commitments (limit ${MAX_ACTIVE_CONTRIBUTORS_PER_POOL})`,
        CONFLICT_KIND.CONTRIBUTOR_LIMIT,
      );
    }
    const contributions: PoolContribution[] = [];
    const bufferPercentByCommitment = new Map<string, number>();
    const cancelledCommitmentIds = new Set<string>();
    for (const contributor of contributors) {
      const snapshot = await this.repository.getSnapshot(contributor.commitmentId, contributor.desiredVersion);
      if (!snapshot) {
        throw new Error(`supply snapshot ${contributor.commitmentId}@${contributor.desiredVersion} is missing`);
      }
      const { supply } = snapshot;
      if (
        supply.capacityPoolId !== pool.capacityPoolId ||
        supply.vendorId !== pool.vendorId ||
        supply.communityId !== pool.communityId ||
        supply.timezone !== pool.timezone
      ) {
        throw new PermanentGenerationError(
          `commitment ${contributor.commitmentId} does not match pool identity`,
          CONFLICT_KIND.POOL_MISMATCH,
        );
      }
      const cancelled = contributor.status === CONTRIBUTOR_STATUS.CANCELLED;
      if (cancelled) cancelledCommitmentIds.add(contributor.commitmentId);
      bufferPercentByCommitment.set(contributor.commitmentId, supply.operationalBufferPercent);
      contributions.push({
        commitmentId: contributor.commitmentId,
        commitmentVersion: contributor.desiredVersion,
        cancelled,
        supply,
      });
    }
    return { contributions, contributors, bufferPercentByCommitment, cancelledCommitmentIds };
  }

  private async generateMonth(
    pool: CapacityPool,
    job: CapacityGenerationJob,
    month: string,
    range: DateRange,
    inputs: LoadedInputs,
    boundaries: number[],
  ): Promise<number> {
    const window = intersectRanges(monthBounds(month), range);
    if (!window) return 0;
    let written = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const stored = await this.repository.listBuckets(pool.capacityPoolId, month, window.from, window.to);
      const storedByDate = new Map<string, CapacityBucket[]>();
      for (const bucket of stored) storedByDate.set(bucket.date, [...(storedByDate.get(bucket.date) ?? []), bucket]);
      const now = this.clock.now().toISOString();
      const changes: BucketChange[] = [];
      for (const date of eachDate(window.from, window.to)) {
        const plan = planDate(inputs.contributions, date, boundaries, { unavailableStaff: inputs.unavailableStaff });
        for (const duplicate of plan.duplicates) {
          await this.conflicts.open(
            {
              capacityPoolId: pool.capacityPoolId,
              kind: CONFLICT_KIND.DUPLICATE_CREW_CONTRIBUTION,
              date: duplicate.date,
              crewId: duplicate.crewId,
              commitmentId: duplicate.commitmentId,
              details: {
                overlappingCommitmentId: duplicate.overlappingCommitmentId,
                overlapStartTime: duplicate.overlapStartTime,
                overlapEndTime: duplicate.overlapEndTime,
                salesBlocked: true,
              },
            },
            now,
          );
        }
        changes.push(
          ...reconcileDate(storedByDate.get(date) ?? [], plan.blocks, {
            capacityPoolId: pool.capacityPoolId,
            timezone: pool.timezone,
            revision: job.revision,
            now,
            cancelledCommitmentIds: inputs.cancelledCommitmentIds,
          }),
        );
      }
      try {
        written = await this.writeChanges(pool, job, changes);
        break;
      } catch (error) {
        // A bucket changed under us (e.g. a concurrent writer); re-read the month and retry.
        if (!(error instanceof BucketVersionConflict) || attempt === 2) throw error;
      }
    }
    await this.repository.transact([
      this.repository.poolFenceAction(pool.capacityPoolId, job.revision),
      this.repository.jobLeaseFenceAction(pool.capacityPoolId, job.revision, job.leaseToken as string),
      this.repository.chunkPutAction({
        capacityPoolId: pool.capacityPoolId,
        revision: job.revision,
        month,
        bucketsWritten: written,
        completedAt: this.clock.now().toISOString(),
      }),
    ]).catch((error) => this.rethrowFence(error));
    return written;
  }

  private async writeChanges(pool: CapacityPool, job: CapacityGenerationJob, changes: BucketChange[]): Promise<number> {
    const now = this.clock.now().toISOString();
    for (let index = 0; index < changes.length; index += BUCKET_WRITE_BATCH) {
      const batch = changes.slice(index, index + BUCKET_WRITE_BATCH);
      const actions = [
        this.repository.poolFenceAction(pool.capacityPoolId, job.revision),
        this.repository.jobLeaseFenceAction(pool.capacityPoolId, job.revision, job.leaseToken as string),
        ...batch.flatMap((change) => this.repository.bucketChangeActions(change, job.revision)),
      ];
      try {
        await this.repository.transact(actions);
      } catch (error) {
        this.rethrowFence(error);
      }
      for (const change of batch) {
        const subject = {
          kind: CONFLICT_KIND.OVERCOMMITTED,
          date: change.next.date,
          crewId: change.next.crewId,
          blockId: change.next.blockId,
        };
        if (change.next.deficitMinutes > 0) {
          await this.conflicts.open(
            {
              capacityPoolId: pool.capacityPoolId,
              ...subject,
              commitmentId: change.next.commitmentId,
              commitmentVersion: change.next.commitmentVersion,
              details: {
                deficitMinutes: change.next.deficitMinutes,
                heldMinutes: change.next.heldMinutes,
                soldMinutes: change.next.soldMinutes,
                sellableMinutes: change.next.sellableMinutes,
              },
            },
            now,
          );
          recordCapacityMetric(CAPACITY_METRIC.OVERCOMMITTED_BUCKETS);
          recordCapacityMetric(CAPACITY_METRIC.DEFICIT_MINUTES, change.next.deficitMinutes);
        } else if ((change.previous?.deficitMinutes ?? 0) > 0) {
          await this.conflicts.resolve(pool.capacityPoolId, { ...subject, commitmentId: change.previous?.commitmentId }, now);
        }
      }
    }
    return changes.length;
  }

  /** Index 0 is the pool revision fence and index 1 the job lease fence in every guarded write. */
  private rethrowFence(error: unknown): never {
    if (error instanceof ConditionalWriteConflictError) {
      const failed = error.failedTransactItemIndexes ?? [];
      if (failed.includes(0)) throw new SupersededError('a newer inventory revision was requested');
      if (failed.includes(1)) throw new LeaseLostError('generation lease was taken over');
      throw new BucketVersionConflict();
    }
    throw error;
  }

  private async validate(
    pool: CapacityPool,
    range: DateRange,
    inputs: LoadedInputs,
    boundaries: number[],
  ): Promise<string[]> {
    const issues: string[] = [];
    for (const month of eachMonth(range.from, range.to)) {
      const window = intersectRanges(monthBounds(month), range);
      if (!window) continue;
      const stored = await this.repository.listBuckets(pool.capacityPoolId, month, window.from, window.to);
      const storedByDate = new Map<string, CapacityBucket[]>();
      for (const bucket of stored) storedByDate.set(bucket.date, [...(storedByDate.get(bucket.date) ?? []), bucket]);
      for (const date of eachDate(window.from, window.to)) {
        const plan = planDate(inputs.contributions, date, boundaries, { unavailableStaff: inputs.unavailableStaff });
        for (const issue of validateStoredDate(date, storedByDate.get(date) ?? [], plan.blocks, inputs.bufferPercentByCommitment)) {
          issues.push(`${issue.date}:${issue.crewId ?? '-'}:${issue.blockId ?? '-'}:${issue.issue}`);
        }
      }
    }
    return issues;
  }

  /**
   * Publication barrier: readers only see a revision once the pool's active
   * revision moves, which happens atomically with marking the job ready and
   * recording which commitment versions it applied.
   */
  private async publish(
    capacityPoolId: string,
    job: CapacityGenerationJob,
    range: DateRange,
    inputs: LoadedInputs,
  ): Promise<CapacityPool> {
    const pool = await this.repository.getPool(capacityPoolId);
    if (!pool || pool.desiredInventoryRevision !== job.revision) throw new SupersededError('superseded before publish');
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const today = this.todayIn(pool);
    const horizon = inventoryHorizon(today, this.policy());
    const latestJob = await this.repository.getJob(capacityPoolId, job.revision);
    if (!latestJob || latestJob.leaseToken !== job.leaseToken) throw new LeaseLostError('lease lost before publish');

    const nextPool: CapacityPool = {
      ...pool,
      activeInventoryRevision: job.revision,
      generationStatus: GENERATION_STATUS.READY,
      coverageFrom: range.from,
      // The day may have rolled over since the range was fixed; never claim dates not written.
      coverageThrough: minIso(horizon.to, range.to),
      lastPublishedAt: nowIso,
      nextHorizonCheckAt: new Date(zonedTimeToUtcMs(addDays(today, 1), 0, pool.timezone)).toISOString(),
      version: pool.version + 1,
      updatedAt: nowIso,
    };
    const nextJob: CapacityGenerationJob = { ...latestJob, status: GENERATION_STATUS.READY, completedAt: nowIso, version: latestJob.version + 1, updatedAt: nowIso };
    delete nextJob.leaseToken;
    delete nextJob.leaseExpiresAt;

    const actions: TransactAction[] = [
      this.repository.poolPutAction(nextPool, pool.version),
      this.repository.jobPutAction(nextJob, latestJob.version),
    ];
    for (const contributor of inputs.contributors) {
      if (contributor.appliedVersion >= contributor.desiredVersion) continue;
      actions.push(
        this.repository.contributorPutAction(
          { ...contributor, appliedVersion: contributor.desiredVersion, version: contributor.version + 1, updatedAt: nowIso },
          contributor.version,
        ),
      );
      const state = await this.repository.getCommitmentState(contributor.commitmentId);
      if (state && state.appliedVersion < contributor.desiredVersion) {
        const nextState: CapacityCommitmentState = {
          ...state,
          appliedVersion: contributor.desiredVersion,
          version: state.version + 1,
          updatedAt: nowIso,
        };
        actions.push(this.repository.commitmentStatePutAction(nextState, state.version));
      }
    }
    try {
      await this.repository.transact(actions);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const latest = await this.repository.getPool(capacityPoolId);
        if (!latest || latest.desiredInventoryRevision !== job.revision) throw new SupersededError('superseded during publish');
      }
      throw error;
    }
    return nextPool;
  }
}

class BucketVersionConflict extends Error {
  constructor() {
    super('capacity bucket changed concurrently');
  }
}

function minIso(left: string, right: string): string {
  return left <= right ? left : right;
}

let service: CapacityGenerationService | undefined;

export function getCapacityGenerationService(): CapacityGenerationService {
  service ??= new CapacityGenerationService();
  return service;
}
