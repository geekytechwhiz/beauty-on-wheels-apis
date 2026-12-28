import { civilDateInTimezone, VendorCommitmentSupplySchema } from '@api-hub/event-platform';
import { ValidationError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { eachDate, maxDate } from '../domain/calendar';
import { parseBlockBoundaries, planDate, type PlannedBlock, type PoolContribution } from '../domain/capacity-plan';
import { OBLIGATION_COVERAGE, SUPPLY_ASSESSMENT_OUTCOME } from '../domain/constants';
import { assessSupplyImpact, type SupplyImpactAssessment } from '../domain/supply-impact';
import { isCancelledSupply, supplySemanticIssues } from '../domain/supply-snapshot';
import {
  getCapacityInventoryRepository,
  type CapacityInventoryRepository,
} from '../repositories/capacity-inventory.repository';
import { systemClock, type Clock } from './capacity-generation.service';
import { CapacityQueryService, poolGenerationStatus } from './capacity-query.service';

export interface SupplyChangeAssessment extends SupplyImpactAssessment {
  capacityPoolId: string;
  commitmentId: string;
  proposedCommitmentVersion: number;
  assessedFrom?: string;
  assessedThrough?: string;
  /** This assessment informs; Vendor's legacy obligation validator remains the gate. */
  advisoryOnly: true;
}

/**
 * Advisory impact of a proposed commitment supply on generated inventory.
 * Never authoritative in Phase 2: unreconciled legacy obligations make any
 * reduction `indeterminate`, and an unpublished pool is `notReady`.
 */
export class SupplyImpactService {
  private readonly query: CapacityQueryService;

  constructor(
    private readonly repository: CapacityInventoryRepository = getCapacityInventoryRepository(),
    config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
  ) {
    this.query = new CapacityQueryService(repository, config);
  }

  async assess(input: { proposedSupply?: unknown }): Promise<SupplyChangeAssessment> {
    const parsed = VendorCommitmentSupplySchema.safeParse(input.proposedSupply);
    if (!parsed.success) throw new ValidationError('proposedSupply does not match the commitment supply contract');
    const proposed = parsed.data;
    const issues = supplySemanticIssues(proposed);
    if (issues.length > 0) throw new ValidationError(`proposedSupply is invalid: ${issues.join('; ')}`);

    const base = {
      capacityPoolId: proposed.capacityPoolId,
      commitmentId: proposed.commitmentId,
      proposedCommitmentVersion: proposed.commitmentVersion,
      advisoryOnly: true as const,
    };
    const pool = await this.repository.getPool(proposed.capacityPoolId);
    const notReady = (reason: string): SupplyChangeAssessment => ({
      ...base,
      outcome: SUPPLY_ASSESSMENT_OUTCOME.NOT_READY,
      obligationCoverage: pool?.obligationCoverage ?? OBLIGATION_COVERAGE.NOT_RECONCILED,
      reducedDates: [],
      totalReducedMinutes: 0,
      totalDeficitMinutes: 0,
      reasons: [reason],
    });
    if (!pool) return notReady('capacityPoolNotGenerated');
    if (poolGenerationStatus(pool) !== 'ready' || !pool.coverageFrom || !pool.coverageThrough) {
      return notReady('capacityInventoryNotReady');
    }

    const today = civilDateInTimezone(this.clock.now(), pool.timezone);
    const from = maxDate(today, pool.coverageFrom);
    const to = pool.coverageThrough;
    if (from > to) return notReady('capacityInventoryOutsideHorizon');

    const contributions: PoolContribution[] = [];
    for (const contributor of await this.repository.listContributors(pool.capacityPoolId)) {
      if (contributor.commitmentId === proposed.commitmentId || contributor.appliedVersion === 0) continue;
      const snapshot = await this.repository.getSnapshot(contributor.commitmentId, contributor.appliedVersion);
      if (!snapshot) return notReady('appliedSupplySnapshotMissing');
      contributions.push({
        commitmentId: contributor.commitmentId,
        commitmentVersion: contributor.appliedVersion,
        cancelled: isCancelledSupply(snapshot.supply),
        supply: snapshot.supply,
      });
    }
    contributions.push({
      commitmentId: proposed.commitmentId,
      commitmentVersion: proposed.commitmentVersion,
      cancelled: isCancelledSupply(proposed),
      supply: proposed,
    });

    const boundaries = parseBlockBoundaries(pool.blockBoundaries.join(','));
    // Same absences the published inventory was planned with.
    const published = await this.repository.getJob(pool.capacityPoolId, pool.activeInventoryRevision);
    const unavailableStaff = new Set(published?.unavailableStaff ?? []);
    const planned: PlannedBlock[] = [];
    for (const date of eachDate(from, to)) planned.push(...planDate(contributions, date, boundaries, { unavailableStaff }).blocks);
    const stored = (await this.query.bucketsInRange(pool.capacityPoolId, from, to)).filter(
      (bucket) => !bucket.retired || bucket.heldMinutes + bucket.soldMinutes > 0,
    );

    return {
      ...base,
      ...assessSupplyImpact({ stored, proposed: planned, obligationCoverage: pool.obligationCoverage }),
      assessedFrom: from,
      assessedThrough: to,
    };
  }
}

let service: SupplyImpactService | undefined;

export function getSupplyImpactService(): SupplyImpactService {
  service ??= new SupplyImpactService();
  return service;
}
