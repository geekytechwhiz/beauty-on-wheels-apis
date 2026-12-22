import { civilDateInTimezone } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { NotFoundError, ValidationError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { daysBetweenInclusive } from '../domain/calendar';
import {
  CONFLICT_KIND,
  INVENTORY_MODE,
  SNAPSHOT_SOURCE,
  TERMINAL_GENERATION_STATUSES,
} from '../domain/constants';
import { inventoryHorizon } from '../domain/horizon';
import {
  getCapacityInventoryRepository,
  type CapacityInventoryRepository,
} from '../repositories/capacity-inventory.repository';
import {
  getVendorSupplyClient,
  type VendorSupplyClient,
} from '../integrations/vendor-supply.client';
import { CapacityConflictRecorder } from './capacity-conflicts';
import { CapacityGenerationService, systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';
import { CommitmentIntakeService, INTAKE_OUTCOME, type IntakeOutcome } from './commitment-intake.service';

const logger = createLogger({ service: 'availability-capacity-reconciliation', redactPII: true });

export interface PoolReconciliationReport {
  capacityPoolId: string;
  vendorCommitments: number;
  ingested: Array<{ commitmentId: string; commitmentVersion: number; outcome: IntakeOutcome }>;
  missingAtVendor: string[];
  versionLag: number;
  horizonGapDays: number;
  stuckJob: boolean;
  generationRequested: boolean;
}

/**
 * Repairs drift between Vendor Service (source of truth for supply) and the
 * local inventory: missed or out-of-order events, lost generations, a horizon
 * that stopped moving and jobs that stopped making progress. Reads Vendor only
 * through its internal API.
 */
export class CapacityReconciliationService {
  private readonly conflicts: CapacityConflictRecorder;

  constructor(
    private readonly repository: CapacityInventoryRepository = getCapacityInventoryRepository(),
    private readonly vendor: VendorSupplyClient = getVendorSupplyClient(),
    private readonly generation: CapacityGenerationService = new CapacityGenerationService(repository),
    private readonly intake: CommitmentIntakeService = new CommitmentIntakeService(repository, generation),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
  ) {
    this.conflicts = new CapacityConflictRecorder(repository);
  }

  async reconcilePool(input: { capacityPoolId?: unknown; correlationId?: string }): Promise<PoolReconciliationReport> {
    if (typeof input.capacityPoolId !== 'string' || !input.capacityPoolId.trim()) {
      throw new ValidationError('capacityPoolId is required');
    }
    const capacityPoolId = input.capacityPoolId.trim();
    const pool = await this.repository.getPool(capacityPoolId);
    if (!pool) throw new NotFoundError('Capacity pool not found');
    const now = this.clock.now();

    const entries = await this.vendor.read({ capacityPoolId }, input.correlationId);
    const report: PoolReconciliationReport = {
      capacityPoolId,
      vendorCommitments: entries.length,
      ingested: [],
      missingAtVendor: [],
      versionLag: 0,
      horizonGapDays: 0,
      stuckJob: false,
      generationRequested: false,
    };

    const contributors = await this.repository.listContributors(capacityPoolId);
    const vendorIds = new Set(entries.map((entry) => entry.commitmentId));
    for (const entry of entries) {
      if (!entry.supply) continue;
      const contributor = contributors.find((item) => item.commitmentId === entry.commitmentId);
      if (!contributor || entry.supply.commitmentVersion > contributor.desiredVersion) {
        recordCapacityMetric(CAPACITY_METRIC.DRIFT);
        const result = await this.intake.ingest({
          supply: entry.supply,
          source: SNAPSHOT_SOURCE.VENDOR_API,
          correlationId: input.correlationId,
        });
        report.ingested.push({
          commitmentId: entry.commitmentId,
          commitmentVersion: entry.supply.commitmentVersion,
          outcome: result.outcome,
        });
      }
      report.versionLag += Math.max(0, entry.supply.commitmentVersion - (contributor?.appliedVersion ?? 0));
    }
    for (const contributor of contributors) {
      if (!vendorIds.has(contributor.commitmentId)) report.missingAtVendor.push(contributor.commitmentId);
    }
    if (report.missingAtVendor.length > 0) {
      recordCapacityMetric(CAPACITY_METRIC.DRIFT);
      await this.conflicts.open(
        {
          capacityPoolId,
          kind: CONFLICT_KIND.POOL_MISMATCH,
          details: { reason: 'contributorsMissingAtVendor', count: report.missingAtVendor.length },
        },
        now.toISOString(),
      );
    }
    if (report.versionLag > 0) recordCapacityMetric(CAPACITY_METRIC.VERSION_LAG, report.versionLag);

    const latest = (await this.repository.getPool(capacityPoolId)) ?? pool;
    if (latest.coverageThrough) {
      const horizon = inventoryHorizon(civilDateInTimezone(now, latest.timezone), {
        horizonMonths: this.config.horizonMonths,
        maxFutureStartDays: this.config.maxFutureStartDays,
      });
      if (latest.coverageThrough < horizon.to) {
        report.horizonGapDays = daysBetweenInclusive(latest.coverageThrough, horizon.to) - 1;
        recordCapacityMetric(CAPACITY_METRIC.HORIZON_GAP, report.horizonGapDays);
      }
    }

    const [job] = await this.repository.listRecentJobs(capacityPoolId, 1);
    if (job && !TERMINAL_GENERATION_STATUSES.includes(job.status)) {
      const idleMs = now.getTime() - Date.parse(job.updatedAt);
      if (idleMs > this.config.stuckJobMinutes * 60_000) {
        report.stuckJob = true;
        recordCapacityMetric(CAPACITY_METRIC.GENERATION_STUCK);
      }
    }

    const ingestedNewRevision = report.ingested.some((item) => item.outcome === INTAKE_OUTCOME.APPLIED);
    const noLiveJob = !job || TERMINAL_GENERATION_STATUSES.includes(job.status);
    const needsRevision =
      latest.activeInventoryRevision !== latest.desiredInventoryRevision || report.horizonGapDays > 0;
    if (this.config.inventoryMode !== INVENTORY_MODE.LEGACY && !ingestedNewRevision && noLiveJob && needsRevision) {
      await this.generation.requestGeneration(capacityPoolId, 'reconciliation', input.correlationId);
      report.generationRequested = true;
    }

    logger.info({ event: 'capacity_pool_reconciled', ...report, correlationId: input.correlationId });
    return report;
  }

  /**
   * Scheduled sweep over bounded work indexes (never a table scan): commitments
   * accepted but not yet applied for longer than the stuck threshold.
   */
  async sweep(limit = this.config.workerBatchSize): Promise<PoolReconciliationReport[]> {
    const threshold = this.clock.now().getTime() - this.config.stuckJobMinutes * 60_000;
    const pending = (await this.repository.listPendingCommitmentStates(limit)).filter(
      (state) => Date.parse(state.updatedAt) < threshold,
    );
    const poolIds = [...new Set(pending.map((state) => state.capacityPoolId))];
    const reports: PoolReconciliationReport[] = [];
    for (const capacityPoolId of poolIds) {
      try {
        reports.push(await this.reconcilePool({ capacityPoolId }));
      } catch (error) {
        logger.error({
          event: 'capacity_pool_reconciliation_failed',
          capacityPoolId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const attention = await this.repository.listAttentionJobs(limit);
    if (attention.length > 0) {
      logger.warn({
        event: 'capacity_generation_needs_attention',
        jobs: attention.map((job) => ({ capacityPoolId: job.capacityPoolId, revision: job.revision, status: job.status })),
      });
    }
    return reports;
  }
}

let service: CapacityReconciliationService | undefined;

export function getCapacityReconciliationService(): CapacityReconciliationService {
  service ??= new CapacityReconciliationService();
  return service;
}
