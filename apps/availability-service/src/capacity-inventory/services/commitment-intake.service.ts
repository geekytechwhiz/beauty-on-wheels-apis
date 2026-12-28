import { NonRetryableError, type VendorCommitmentSupply } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import {
  COMMITMENT_PROCESSING_STATUS,
  CONFLICT_KIND,
  CONTRIBUTOR_STATUS,
  INVENTORY_MODE,
  MAX_ACTIVE_CONTRIBUTORS_PER_POOL,
  OBLIGATION_COVERAGE,
  type SnapshotSource,
} from '../domain/constants';
import type {
  CapacityCommitmentState,
  CapacityPool,
  CapacityPoolContributor,
  CapacitySupplySnapshot,
} from '../domain/records';
import { isCancelledSupply, supplyChecksum, supplySemanticIssues } from '../domain/supply-snapshot';
import {
  getCapacityInventoryRepository,
  type CapacityInventoryRepository,
  type TransactAction,
} from '../repositories/capacity-inventory.repository';
import { CapacityConflictRecorder } from './capacity-conflicts';
import { CapacityGenerationService, systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-capacity-intake', redactPII: true });

export const INTAKE_OUTCOME = {
  APPLIED: 'applied',
  RECORDED: 'recorded',
  DUPLICATE: 'duplicate',
  STALE: 'stale',
  INTEGRITY_CONFLICT: 'integrityConflict',
  POOL_MISMATCH: 'poolMismatch',
  CONTRIBUTOR_LIMIT: 'contributorLimit',
} as const;
export type IntakeOutcome = (typeof INTAKE_OUTCOME)[keyof typeof INTAKE_OUTCOME];

export interface SupplyIntakeInput {
  supply: VendorCommitmentSupply;
  source: SnapshotSource;
  eventId?: string;
  eventType?: string;
  previousCommitmentVersion?: number | null;
  correlationId?: string;
}

export interface SupplyIntakeResult {
  outcome: IntakeOutcome;
  capacityPoolId: string;
  commitmentId: string;
  commitmentVersion: number;
  /** Inventory revision requested for this version (shadow mode only). */
  revision?: number;
}

export class InvalidCommitmentSupplyError extends NonRetryableError {
  constructor(readonly issues: string[]) {
    super(`Commitment supply is invalid: ${issues.join('; ')}`, { code: 'INVALID_COMMITMENT_SUPPLY' });
  }
}

/**
 * Applies one full-state commitment supply version, whatever channel delivered
 * it (event or Vendor API). Versions are monotonic per commitment: older and
 * repeated versions are acknowledged without effect, and a cancellation is
 * terminal. A version is accepted, its pool contribution updated and a new
 * inventory revision requested in a single conditional transaction.
 */
export class CommitmentIntakeService {
  private readonly conflicts: CapacityConflictRecorder;

  constructor(
    private readonly repository: CapacityInventoryRepository = getCapacityInventoryRepository(),
    private readonly generation: CapacityGenerationService = new CapacityGenerationService(repository),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
  ) {
    this.conflicts = new CapacityConflictRecorder(repository);
  }

  async ingest(input: SupplyIntakeInput): Promise<SupplyIntakeResult> {
    const { supply } = input;
    const base = {
      capacityPoolId: supply.capacityPoolId,
      commitmentId: supply.commitmentId,
      commitmentVersion: supply.commitmentVersion,
    };
    const issues = supplySemanticIssues(supply);
    if (issues.length > 0) {
      recordCapacityMetric(CAPACITY_METRIC.EVENT_INVALID);
      throw new InvalidCommitmentSupplyError(issues);
    }

    const now = this.clock.now().toISOString();
    const snapshot: CapacitySupplySnapshot = {
      commitmentId: supply.commitmentId,
      commitmentVersion: supply.commitmentVersion,
      checksum: supplyChecksum(supply),
      supply,
      source: input.source,
      ...(input.eventId ? { eventId: input.eventId } : {}),
      ...(input.eventType ? { eventType: input.eventType } : {}),
      ...(input.previousCommitmentVersion !== undefined ? { previousCommitmentVersion: input.previousCommitmentVersion } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      receivedAt: now,
    };
    const existingSnapshot = await this.repository.putSnapshotIfAbsent(snapshot);
    if (existingSnapshot && existingSnapshot.checksum !== snapshot.checksum) {
      await this.conflicts.open(
        {
          capacityPoolId: supply.capacityPoolId,
          kind: CONFLICT_KIND.SUPPLY_INTEGRITY,
          commitmentId: supply.commitmentId,
          commitmentVersion: supply.commitmentVersion,
          details: { storedChecksum: existingSnapshot.checksum, receivedChecksum: snapshot.checksum, source: input.source },
        },
        now,
      );
      recordCapacityMetric(CAPACITY_METRIC.SUPPLY_INTEGRITY_CONFLICT);
      logger.error({
        event: 'capacity_supply_integrity_conflict',
        ...base,
        correlationId: input.correlationId,
      });
      return { outcome: INTAKE_OUTCOME.INTEGRITY_CONFLICT, ...base };
    }

    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return await this.apply(input, now);
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    throw new Error(`Commitment ${supply.commitmentId}@${supply.commitmentVersion} lost repeated write races`);
  }

  private async apply(input: SupplyIntakeInput, now: string): Promise<SupplyIntakeResult> {
    const { supply } = input;
    const base = {
      capacityPoolId: supply.capacityPoolId,
      commitmentId: supply.commitmentId,
      commitmentVersion: supply.commitmentVersion,
    };
    const state = await this.repository.getCommitmentState(supply.commitmentId);
    const log = { ...base, correlationId: input.correlationId, eventId: input.eventId };

    if (state && state.capacityPoolId !== supply.capacityPoolId) {
      await this.conflicts.open(
        {
          capacityPoolId: supply.capacityPoolId,
          kind: CONFLICT_KIND.POOL_MISMATCH,
          commitmentId: supply.commitmentId,
          commitmentVersion: supply.commitmentVersion,
          details: { recordedPoolId: state.capacityPoolId },
        },
        now,
      );
      logger.error({ event: 'capacity_commitment_pool_changed', ...log, recordedPoolId: state.capacityPoolId });
      return { outcome: INTAKE_OUTCOME.POOL_MISMATCH, ...base };
    }
    if (state?.cancelledAtVersion !== undefined && supply.commitmentVersion > state.cancelledAtVersion) {
      recordCapacityMetric(CAPACITY_METRIC.EVENT_STALE);
      logger.warn({ event: 'capacity_commitment_version_after_cancellation', ...log, cancelledAtVersion: state.cancelledAtVersion });
      return { outcome: INTAKE_OUTCOME.STALE, ...base };
    }
    if (state && supply.commitmentVersion < state.desiredVersion) {
      recordCapacityMetric(CAPACITY_METRIC.EVENT_STALE);
      logger.info({ event: 'capacity_commitment_version_stale', ...log, desiredVersion: state.desiredVersion });
      return { outcome: INTAKE_OUTCOME.STALE, ...base };
    }
    if (state && supply.commitmentVersion === state.desiredVersion) {
      recordCapacityMetric(CAPACITY_METRIC.EVENT_DUPLICATE);
      return { outcome: INTAKE_OUTCOME.DUPLICATE, ...base };
    }
    if (
      state &&
      input.previousCommitmentVersion !== undefined &&
      input.previousCommitmentVersion !== null &&
      input.previousCommitmentVersion > state.desiredVersion
    ) {
      // Snapshots are full state, so the newest version alone is sufficient.
      logger.warn({ event: 'capacity_commitment_version_gap', ...log, lastAcceptedVersion: state.desiredVersion });
    }

    const pool = await this.ensurePool(supply, now);
    if (
      pool.vendorId !== supply.vendorId ||
      pool.communityId !== supply.communityId ||
      pool.timezone !== supply.timezone
    ) {
      await this.conflicts.open(
        {
          capacityPoolId: supply.capacityPoolId,
          kind: CONFLICT_KIND.POOL_MISMATCH,
          commitmentId: supply.commitmentId,
          commitmentVersion: supply.commitmentVersion,
          details: { reason: 'poolIdentityDiffers' },
        },
        now,
      );
      return { outcome: INTAKE_OUTCOME.POOL_MISMATCH, ...base };
    }

    const cancelled = isCancelledSupply(supply);
    const markedPool: CapacityPool = supply.workforce && !pool.workforceBased ? { ...pool, workforceBased: true } : pool;
    const contributor = await this.repository.getContributor(pool.capacityPoolId, supply.commitmentId);
    if (!cancelled && (!contributor || contributor.status !== CONTRIBUTOR_STATUS.ACTIVE)) {
      const active = (await this.repository.listContributors(pool.capacityPoolId)).filter(
        (item) => item.status === CONTRIBUTOR_STATUS.ACTIVE,
      );
      if (active.length >= MAX_ACTIVE_CONTRIBUTORS_PER_POOL) {
        await this.conflicts.open(
          {
            capacityPoolId: pool.capacityPoolId,
            kind: CONFLICT_KIND.CONTRIBUTOR_LIMIT,
            commitmentId: supply.commitmentId,
            commitmentVersion: supply.commitmentVersion,
            details: { activeContributors: active.length, limit: MAX_ACTIVE_CONTRIBUTORS_PER_POOL },
          },
          now,
        );
        return { outcome: INTAKE_OUTCOME.CONTRIBUTOR_LIMIT, ...base };
      }
    }

    const generates = this.config.inventoryMode !== INVENTORY_MODE.LEGACY;
    const request = generates
      ? this.generation.buildGenerationRequest(markedPool, {
          reason: cancelled ? 'commitmentCancelled' : state ? 'commitmentUpdated' : 'commitmentActivated',
          sourceVersions: { [supply.commitmentId]: supply.commitmentVersion },
          correlationId: input.correlationId,
        })
      : undefined;

    const nextState: CapacityCommitmentState = {
      commitmentId: supply.commitmentId,
      capacityPoolId: supply.capacityPoolId,
      vendorId: supply.vendorId,
      communityId: supply.communityId,
      observedVersion: Math.max(state?.observedVersion ?? 0, supply.commitmentVersion),
      desiredVersion: supply.commitmentVersion,
      appliedVersion: state?.appliedVersion ?? 0,
      ...(cancelled ? { cancelledAtVersion: supply.commitmentVersion } : {}),
      processingStatus: COMMITMENT_PROCESSING_STATUS.PENDING,
      ...(input.eventId ? { lastEventId: input.eventId } : {}),
      version: (state?.version ?? 0) + 1,
      updatedAt: now,
    };
    const nextContributor: CapacityPoolContributor = {
      capacityPoolId: pool.capacityPoolId,
      commitmentId: supply.commitmentId,
      status: cancelled ? CONTRIBUTOR_STATUS.CANCELLED : CONTRIBUTOR_STATUS.ACTIVE,
      desiredVersion: supply.commitmentVersion,
      appliedVersion: contributor?.appliedVersion ?? 0,
      salesBlocked: supply.salesBlocked,
      effectiveFrom: supply.effectiveFrom,
      effectiveTo: supply.effectiveTo,
      requestedRevision: request?.job.revision ?? contributor?.requestedRevision ?? 0,
      version: (contributor?.version ?? 0) + 1,
      updatedAt: now,
    };

    const actions: TransactAction[] = [
      this.repository.commitmentStatePutAction(nextState, state ? state.version : null),
      this.repository.contributorPutAction(nextContributor, contributor ? contributor.version : null),
      ...(request?.actions ?? []),
    ];
    await this.repository.transact(actions);

    recordCapacityMetric(CAPACITY_METRIC.EVENT_RECEIVED);
    logger.info({
      event: 'capacity_commitment_version_accepted',
      ...log,
      source: input.source,
      cancelled,
      salesBlocked: supply.salesBlocked,
      revision: request?.job.revision,
    });
    return {
      outcome: generates ? INTAKE_OUTCOME.APPLIED : INTAKE_OUTCOME.RECORDED,
      ...base,
      ...(request ? { revision: request.job.revision } : {}),
    };
  }

  private async ensurePool(supply: VendorCommitmentSupply, now: string): Promise<CapacityPool> {
    const existing = await this.repository.getPool(supply.capacityPoolId);
    if (existing) return existing;
    const pool: CapacityPool = {
      capacityPoolId: supply.capacityPoolId,
      vendorId: supply.vendorId,
      communityId: supply.communityId,
      timezone: supply.timezone,
      crewIds: [...supply.crewIds].sort(),
      inventoryMode: this.config.inventoryMode,
      obligationCoverage: OBLIGATION_COVERAGE.NOT_RECONCILED,
      blockBoundaries: [...this.config.blockBoundaries],
      desiredInventoryRevision: 0,
      activeInventoryRevision: 0,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    if (await this.repository.createPool(pool)) return pool;
    const raced = await this.repository.getPool(supply.capacityPoolId);
    if (!raced) throw new Error(`Capacity pool ${supply.capacityPoolId} could not be created`);
    return raced;
  }
}
