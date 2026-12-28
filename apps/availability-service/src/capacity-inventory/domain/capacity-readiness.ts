import type { CapacityBucket } from './capacity-bucket';
import {
  BLOCK_REASON,
  BUCKET_STATUS,
  CONFLICT_STATUS,
  OBLIGATION_COVERAGE,
  POOL_GENERATION_STATUS,
  type PoolGenerationStatus,
} from './constants';
import type { CapacityConflict, CapacityPool } from './records';

/**
 * Commitment inventory readiness (Phase 8.4 G-06). Advisory: it explains whether a
 * vendor's crew-minute inventory can be trusted for planning and sale over a date
 * range. It never changes inventory and never substitutes zero for an unknown.
 */
export const CAPACITY_READINESS_STATUS = {
  READY: 'ready',
  ATTENTION: 'attention',
  NOT_READY: 'notReady',
  NOT_CONFIGURED: 'notConfigured',
} as const;

export type CapacityReadinessStatus =
  (typeof CAPACITY_READINESS_STATUS)[keyof typeof CAPACITY_READINESS_STATUS];

export const CAPACITY_READINESS_REASON = {
  NO_POOLS: 'noPools',
  NOT_GENERATED: 'notGenerated',
  GENERATING: 'generating',
  GENERATION_FAILED: 'generationFailed',
  COVERAGE_GAP: 'coverageGap',
  NO_SELLABLE_SUPPLY: 'noSellableSupply',
  OPEN_CONFLICTS: 'openConflicts',
  OVERCOMMITTED: 'overcommitted',
  SUPPLY_CONFLICT: 'supplyConflict',
  PENDING_MIGRATION: 'pendingMigration',
  SALES_BLOCKED: 'salesBlocked',
  OBLIGATIONS_NOT_RECONCILED: 'obligationsNotReconciled',
} as const;

export type CapacityReadinessReason =
  (typeof CAPACITY_READINESS_REASON)[keyof typeof CAPACITY_READINESS_REASON];

const BLOCKING = new Set<CapacityReadinessReason>([
  CAPACITY_READINESS_REASON.NO_POOLS,
  CAPACITY_READINESS_REASON.NOT_GENERATED,
  CAPACITY_READINESS_REASON.GENERATION_FAILED,
  CAPACITY_READINESS_REASON.COVERAGE_GAP,
  CAPACITY_READINESS_REASON.NO_SELLABLE_SUPPLY,
]);

export interface ReadinessTotals {
  sellableMinutes: number;
  heldMinutes: number;
  soldMinutes: number;
  renewalReservedMinutes: number;
  availableMinutes: number;
  deficitMinutes: number;
  salesBlockedMinutes: number;
  supplyConflictMinutes: number;
  pendingMigrationMinutes: number;
  overcommittedBuckets: number;
}

export interface PoolReadiness {
  status: CapacityReadinessStatus;
  reasonCodes: CapacityReadinessReason[];
  totals: ReadinessTotals;
  openConflicts: { count: number; truncated: boolean };
}

export function emptyReadinessTotals(): ReadinessTotals {
  return {
    sellableMinutes: 0,
    heldMinutes: 0,
    soldMinutes: 0,
    renewalReservedMinutes: 0,
    availableMinutes: 0,
    deficitMinutes: 0,
    salesBlockedMinutes: 0,
    supplyConflictMinutes: 0,
    pendingMigrationMinutes: 0,
    overcommittedBuckets: 0,
  };
}

export function addReadinessBucket(totals: ReadinessTotals, bucket: CapacityBucket): void {
  if (bucket.retired && bucket.heldMinutes + bucket.soldMinutes === 0) return;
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

export function isUnresolvedConflict(conflict: Pick<CapacityConflict, 'status'>): boolean {
  return conflict.status !== CONFLICT_STATUS.RESOLVED;
}

export function evaluatePoolReadiness(input: {
  pool: Pick<CapacityPool, 'coverageFrom' | 'coverageThrough' | 'obligationCoverage'>;
  generationStatus: PoolGenerationStatus;
  range: { fromDate: string; toDate: string };
  totals: ReadinessTotals;
  openConflicts: { count: number; truncated: boolean };
}): PoolReadiness {
  const reasons: CapacityReadinessReason[] = [];
  const { pool, generationStatus, range, totals } = input;
  if (generationStatus === POOL_GENERATION_STATUS.NOT_GENERATED) reasons.push(CAPACITY_READINESS_REASON.NOT_GENERATED);
  if (generationStatus === POOL_GENERATION_STATUS.FAILED) reasons.push(CAPACITY_READINESS_REASON.GENERATION_FAILED);
  if (generationStatus === POOL_GENERATION_STATUS.GENERATING) reasons.push(CAPACITY_READINESS_REASON.GENERATING);
  if (
    generationStatus !== POOL_GENERATION_STATUS.NOT_GENERATED
    && (!pool.coverageFrom || !pool.coverageThrough || pool.coverageFrom > range.fromDate || pool.coverageThrough < range.toDate)
  ) {
    reasons.push(CAPACITY_READINESS_REASON.COVERAGE_GAP);
  }
  if (generationStatus !== POOL_GENERATION_STATUS.NOT_GENERATED && totals.sellableMinutes === 0) {
    reasons.push(CAPACITY_READINESS_REASON.NO_SELLABLE_SUPPLY);
  }
  if (input.openConflicts.count > 0) reasons.push(CAPACITY_READINESS_REASON.OPEN_CONFLICTS);
  if (totals.deficitMinutes > 0 || totals.overcommittedBuckets > 0) reasons.push(CAPACITY_READINESS_REASON.OVERCOMMITTED);
  if (totals.supplyConflictMinutes > 0) reasons.push(CAPACITY_READINESS_REASON.SUPPLY_CONFLICT);
  if (totals.pendingMigrationMinutes > 0) reasons.push(CAPACITY_READINESS_REASON.PENDING_MIGRATION);
  if (totals.salesBlockedMinutes > 0) reasons.push(CAPACITY_READINESS_REASON.SALES_BLOCKED);
  if (pool.obligationCoverage !== OBLIGATION_COVERAGE.RECONCILED) {
    reasons.push(CAPACITY_READINESS_REASON.OBLIGATIONS_NOT_RECONCILED);
  }
  return { status: statusFor(reasons), reasonCodes: reasons, totals, openConflicts: input.openConflicts };
}

export function statusFor(reasons: readonly CapacityReadinessReason[]): CapacityReadinessStatus {
  if (reasons.includes(CAPACITY_READINESS_REASON.NO_POOLS)) return CAPACITY_READINESS_STATUS.NOT_CONFIGURED;
  if (reasons.some((reason) => BLOCKING.has(reason))) return CAPACITY_READINESS_STATUS.NOT_READY;
  if (reasons.length > 0) return CAPACITY_READINESS_STATUS.ATTENTION;
  return CAPACITY_READINESS_STATUS.READY;
}

const RANK: Record<CapacityReadinessStatus, number> = {
  [CAPACITY_READINESS_STATUS.READY]: 0,
  [CAPACITY_READINESS_STATUS.ATTENTION]: 1,
  [CAPACITY_READINESS_STATUS.NOT_READY]: 2,
  [CAPACITY_READINESS_STATUS.NOT_CONFIGURED]: 3,
};

/** Worst pool wins; a vendor without pools is notConfigured. */
export function overallReadiness(statuses: readonly CapacityReadinessStatus[]): CapacityReadinessStatus {
  if (statuses.length === 0) return CAPACITY_READINESS_STATUS.NOT_CONFIGURED;
  return statuses.reduce((worst, status) => (RANK[status] > RANK[worst] ? status : worst), CAPACITY_READINESS_STATUS.READY as CapacityReadinessStatus);
}
