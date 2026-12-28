import { createLogger } from '@api-hub/observability';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { INVENTORY_MODE } from '../domain/constants';
import {
  getCapacityInventoryRepository,
  type CapacityInventoryRepository,
} from '../repositories/capacity-inventory.repository';
import {
  CapacityGenerationService,
  systemClock,
  type Clock,
  type GenerationRunResult,
} from './capacity-generation.service';
import { WorkforceRebalanceService } from './workforce-rebalance.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const logger = createLogger({ service: 'availability-capacity-workers', redactPII: true });

/** Leaves time for the final transaction before the Lambda deadline. */
const SAFETY_MARGIN_MS = 10_000;

export class CapacityWorkersService {
  constructor(
    private readonly repository: CapacityInventoryRepository = getCapacityInventoryRepository(),
    private readonly generation: CapacityGenerationService = new CapacityGenerationService(repository),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    private readonly rebalance: WorkforceRebalanceService = new WorkforceRebalanceService(undefined, generation, clock),
  ) {}

  /** Resumes due generation jobs (new, yielded, retry-scheduled or lease-expired). */
  async runDueGenerations(remainingMs: () => number): Promise<GenerationRunResult[]> {
    const now = this.clock.now();
    const due = await this.repository.listDueJobs(now.toISOString(), this.config.workerBatchSize);
    const results: GenerationRunResult[] = [];
    for (const job of due) {
      const budget = Math.min(this.config.generationTimeBudgetMs, remainingMs() - SAFETY_MARGIN_MS);
      if (budget <= 0) break;
      if (now.getTime() - Date.parse(job.createdAt) > this.config.stuckJobMinutes * 60_000) {
        recordCapacityMetric(CAPACITY_METRIC.GENERATION_STUCK);
      }
      try {
        results.push(await this.rebalance.generateAndRebalance(job.capacityPoolId, job.revision, budget));
      } catch (error) {
        logger.error({
          event: 'capacity_generation_worker_failed',
          capacityPoolId: job.capacityPoolId,
          revision: job.revision,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return results;
  }

  /**
   * Rolls the horizon forward for pools whose published inventory is current.
   * Pools still generating are skipped; their next publish moves the horizon.
   */
  async extendHorizons(): Promise<string[]> {
    if (this.config.inventoryMode === INVENTORY_MODE.LEGACY) return [];
    const pools = await this.repository.listPoolsDueForHorizon(
      this.clock.now().toISOString(),
      this.config.workerBatchSize,
    );
    const requested: string[] = [];
    for (const pool of pools) {
      if (pool.activeInventoryRevision === 0 || pool.activeInventoryRevision !== pool.desiredInventoryRevision) continue;
      const job = await this.generation.requestGeneration(pool.capacityPoolId, 'horizonExtension');
      if (job) requested.push(pool.capacityPoolId);
    }
    return requested;
  }
}

let service: CapacityWorkersService | undefined;

export function getCapacityWorkersService(): CapacityWorkersService {
  service ??= new CapacityWorkersService();
  return service;
}
