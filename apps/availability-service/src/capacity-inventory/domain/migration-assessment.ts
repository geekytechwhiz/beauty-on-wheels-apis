import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import { eachDate, type DateRange } from './calendar';
import { planDate, type PoolContribution } from './capacity-plan';
import { MAX_ACTIVE_CONTRIBUTORS_PER_POOL, OBLIGATION_COVERAGE } from './constants';
import type { CapacityPool } from './records';
import { isCancelledSupply, supplySemanticIssues } from './supply-snapshot';

export const MIGRATION_VERDICT = {
  BLOCKED: 'blocked',
  READY_FOR_SHADOW: 'readyForShadow',
  SHADOW_LAGGING: 'shadowLagging',
  SHADOW_CURRENT: 'shadowCurrent',
} as const;
export type MigrationVerdict = (typeof MIGRATION_VERDICT)[keyof typeof MIGRATION_VERDICT];

export interface GeneratedPoolState {
  pool: CapacityPool | null;
  openConflictCount: number;
}

export interface PoolMigrationAssessment {
  capacityPoolId: string;
  vendorIds: string[];
  communityIds: string[];
  commitments: Array<{
    commitmentId: string;
    commitmentVersion: number;
    status: string;
    salesBlocked: boolean;
    issues: string[];
  }>;
  blockers: string[];
  duplicateContributions: number;
  horizon: DateRange;
  expected: { productiveMinutes: number; sellableMinutes: number; bufferMinutes: number; crewDays: number };
  generated?: {
    exists: boolean;
    inventoryMode?: string;
    generationStatus?: string;
    activeInventoryRevision?: number;
    desiredInventoryRevision?: number;
    coverageFrom?: string;
    coverageThrough?: string;
    openConflictCount: number;
  };
  /** Legacy slot/visit obligations are not mapped to pools until Phase 3 reconciliation. */
  obligationCoverage: typeof OBLIGATION_COVERAGE.NOT_RECONCILED;
  verdict: MigrationVerdict;
}

export interface MigrationAssessmentReport {
  generatedAt: string;
  horizon: DateRange;
  totals: {
    pools: number;
    commitments: number;
    blocked: number;
    readyForShadow: number;
    shadowLagging: number;
    shadowCurrent: number;
    sellableMinutes: number;
  };
  pools: PoolMigrationAssessment[];
}

/** Latest supply per commitment; older versions in an export are superseded, not merged. */
function latestByCommitment(supplies: readonly VendorCommitmentSupply[]): VendorCommitmentSupply[] {
  const latest = new Map<string, VendorCommitmentSupply>();
  for (const supply of supplies) {
    const current = latest.get(supply.commitmentId);
    if (!current || supply.commitmentVersion > current.commitmentVersion) latest.set(supply.commitmentId, supply);
  }
  return [...latest.values()];
}

/**
 * Read-only comparison of Vendor Service supply with what shadow generation would
 * produce (and, when provided, what it has produced). Pure: callers fetch inputs.
 */
export function buildCapacityMigrationAssessment(input: {
  supplies: readonly VendorCommitmentSupply[];
  horizon: DateRange;
  blockBoundaries: readonly number[];
  generated?: ReadonlyMap<string, GeneratedPoolState>;
  now: Date;
}): MigrationAssessmentReport {
  const byPool = new Map<string, VendorCommitmentSupply[]>();
  for (const supply of latestByCommitment(input.supplies)) {
    const list = byPool.get(supply.capacityPoolId) ?? [];
    list.push(supply);
    byPool.set(supply.capacityPoolId, list);
  }

  const pools: PoolMigrationAssessment[] = [];
  for (const [capacityPoolId, supplies] of [...byPool.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    supplies.sort((a, b) => a.commitmentId.localeCompare(b.commitmentId));
    const commitments = supplies.map((supply) => ({
      commitmentId: supply.commitmentId,
      commitmentVersion: supply.commitmentVersion,
      status: supply.status,
      salesBlocked: supply.salesBlocked,
      issues: supplySemanticIssues(supply),
    }));
    const vendorIds = [...new Set(supplies.map((supply) => supply.vendorId))].sort();
    const communityIds = [...new Set(supplies.map((supply) => supply.communityId))].sort();
    const timezones = new Set(supplies.map((supply) => supply.timezone));
    const live = supplies.filter((supply) => !isCancelledSupply(supply));

    const blockers: string[] = [];
    if (commitments.some((commitment) => commitment.issues.length > 0)) blockers.push('invalidSupply');
    if (vendorIds.length > 1 || communityIds.length > 1 || timezones.size > 1) blockers.push('poolIdentityMismatch');
    if (live.length > MAX_ACTIVE_CONTRIBUTORS_PER_POOL) blockers.push('contributorLimitExceeded');

    const expected = { productiveMinutes: 0, sellableMinutes: 0, bufferMinutes: 0, crewDays: 0 };
    let duplicateContributions = 0;
    if (!blockers.includes('invalidSupply')) {
      const contributions: PoolContribution[] = supplies.map((supply) => ({
        commitmentId: supply.commitmentId,
        commitmentVersion: supply.commitmentVersion,
        cancelled: isCancelledSupply(supply),
        supply,
      }));
      for (const date of eachDate(input.horizon.from, input.horizon.to)) {
        const plan = planDate(contributions, date, input.blockBoundaries);
        duplicateContributions += plan.duplicates.length;
        const crewDays = new Set<string>();
        for (const block of plan.blocks) {
          expected.productiveMinutes += block.productiveMinutes;
          expected.sellableMinutes += block.sellableMinutes;
          expected.bufferMinutes += block.bufferMinutes;
          crewDays.add(block.crewId);
        }
        expected.crewDays += crewDays.size;
      }
    }

    const state = input.generated?.get(capacityPoolId);
    const pool = state?.pool ?? null;
    const generated = state
      ? {
          exists: pool !== null,
          inventoryMode: pool?.inventoryMode,
          generationStatus: pool?.generationStatus,
          activeInventoryRevision: pool?.activeInventoryRevision,
          desiredInventoryRevision: pool?.desiredInventoryRevision,
          coverageFrom: pool?.coverageFrom,
          coverageThrough: pool?.coverageThrough,
          openConflictCount: state.openConflictCount,
        }
      : undefined;

    let verdict: MigrationVerdict = MIGRATION_VERDICT.READY_FOR_SHADOW;
    if (blockers.length > 0) {
      verdict = MIGRATION_VERDICT.BLOCKED;
    } else if (pool) {
      const current =
        pool.activeInventoryRevision > 0 &&
        pool.activeInventoryRevision === pool.desiredInventoryRevision &&
        (pool.coverageThrough ?? '') >= input.horizon.to &&
        state?.openConflictCount === 0;
      verdict = current ? MIGRATION_VERDICT.SHADOW_CURRENT : MIGRATION_VERDICT.SHADOW_LAGGING;
    }

    pools.push({
      capacityPoolId,
      vendorIds,
      communityIds,
      commitments,
      blockers,
      duplicateContributions,
      horizon: input.horizon,
      expected,
      generated,
      obligationCoverage: OBLIGATION_COVERAGE.NOT_RECONCILED,
      verdict,
    });
  }

  const count = (verdict: MigrationVerdict) => pools.filter((pool) => pool.verdict === verdict).length;
  return {
    generatedAt: input.now.toISOString(),
    horizon: input.horizon,
    totals: {
      pools: pools.length,
      commitments: pools.reduce((total, pool) => total + pool.commitments.length, 0),
      blocked: count(MIGRATION_VERDICT.BLOCKED),
      readyForShadow: count(MIGRATION_VERDICT.READY_FOR_SHADOW),
      shadowLagging: count(MIGRATION_VERDICT.SHADOW_LAGGING),
      shadowCurrent: count(MIGRATION_VERDICT.SHADOW_CURRENT),
      sellableMinutes: pools.reduce((total, pool) => total + pool.expected.sellableMinutes, 0),
    },
    pools,
  };
}
