/**
 * Fresh initialization proof for an activation scope whose communities, vendors
 * and crews were created after the environment was cleaned. Every count is read
 * server-side from Booking and the Availability table; operators cannot assert
 * them. Any non-zero count means the scope holds obligations V2 does not know
 * about, so it must go through `legacyMigration` instead.
 */

export const FRESH_INIT_CHECK = {
  /** Legacy (not V2-pinned) paid plans, non-terminal one-time bookings and package visits in Booking. */
  PAID_OBLIGATIONS: 'paidObligations',
  /** Active legacy slot holds, community-visit holds/reservations and confirmed slot allocations. */
  ACTIVE_LEGACY_RESERVATIONS: 'activeLegacyReservations',
  /** Plans awaiting payment and payment attempts that are not yet final. */
  OUTSTANDING_PAYMENT_ATTEMPTS: 'outstandingPaymentAttempts',
  /** V2 held, sold or renewal-reserved minutes (or ownership rows) on scope pools before the first V2 sale. */
  ORPHANED_ALLOCATIONS: 'orphanedAllocations',
  /** Crews shared with pools outside the scope, or scope pools fenced by another scope. */
  CONFLICTING_RESOURCE_OWNERSHIP: 'conflictingResourceOwnership',
  /** Booking could not enumerate every record within its read budget. */
  SOURCE_COMPLETE: 'sourceComplete',
} as const;
export type FreshInitCheck = (typeof FRESH_INIT_CHECK)[keyof typeof FRESH_INIT_CHECK];

export interface FreshInitCheckResult {
  check: FreshInitCheck;
  count: number;
  passed: boolean;
  /** Up to 10 record ids so an operator can locate what blocked the scope. */
  sampleIds?: string[];
  detail?: string;
}

export interface FreshInitAssessment {
  assessmentId: string;
  /** Booking snapshot time; obligations created afterwards are caught by the live re-check at activation. */
  sourceSnapshotId: string;
  assessedAt: string;
  assessedBy: string;
  /** Last date covered by the legacy slot-allocation scan. */
  horizonThrough: string;
  checks: FreshInitCheckResult[];
  /** Sum of every obligation-bearing check; zero for a verified fresh scope. */
  legacyObligationCount: number;
  verified: boolean;
}

export const SAMPLE_LIMIT = 10;

export function freshInitCheck(check: FreshInitCheck, count: number, sampleIds: readonly string[] = [], detail?: string): FreshInitCheckResult {
  return {
    check,
    count,
    passed: count === 0,
    ...(sampleIds.length > 0 ? { sampleIds: sampleIds.slice(0, SAMPLE_LIMIT) } : {}),
    ...(detail && count > 0 ? { detail } : {}),
  };
}

export function obligationCount(checks: readonly FreshInitCheckResult[]): number {
  return checks.filter((check) => check.check !== FRESH_INIT_CHECK.SOURCE_COMPLETE).reduce((sum, check) => sum + check.count, 0);
}

export function failedFreshInitChecks(checks: readonly FreshInitCheckResult[]): string {
  return checks
    .filter((check) => !check.passed)
    .map((check) => `${check.check}=${check.count}`)
    .join(', ');
}
