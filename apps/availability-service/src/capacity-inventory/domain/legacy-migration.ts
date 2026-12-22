import { createHash } from 'node:crypto';

import type { CapacityBucket } from './capacity-bucket';
import { BUCKET_STATUS } from './constants';

/**
 * Phase 6 legacy obligation migration. Pure rules: which legacy obligations
 * consume V2 crew minutes, how each one maps to exactly one bucket, and which
 * conditions block activation. Writes live in the migration service.
 */

export const MIGRATION_POLICY_VERSION = 1;

export const LEGACY_OBLIGATION_KIND = {
  /** Paid, scheduled future visit of a subscription plan. */
  PAID_VISIT: 'paidVisit',
  /** Unpaid future billing cycle the customer is entitled to renew into. */
  RENEWAL_RESERVED: 'renewalReserved',
  /** Paid one-time appointment on the same physical crews. */
  ONE_TIME_APPOINTMENT: 'oneTimeAppointment',
  /** Paid entitlement without a scheduled date yet. */
  UNSCHEDULED_ENTITLEMENT: 'unscheduledEntitlement',
  /** Temporary legacy checkout hold with a live payment attempt. */
  ACTIVE_HOLD: 'activeHold',
} as const;
export type LegacyObligationKind = (typeof LEGACY_OBLIGATION_KIND)[keyof typeof LEGACY_OBLIGATION_KIND];

export const LEGACY_PAYMENT_STATUS = {
  CAPTURED: 'captured',
  PENDING: 'pending',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
  NOT_APPLICABLE: 'notApplicable',
} as const;
export type LegacyPaymentStatus = (typeof LEGACY_PAYMENT_STATUS)[keyof typeof LEGACY_PAYMENT_STATUS];

export const DURATION_SOURCE = {
  /** Duration snapshotted on the plan/booking at purchase time. */
  SNAPSHOT: 'snapshot',
  /** Duration from an owner-approved migration mapping. */
  APPROVED_MAPPING: 'approvedMapping',
} as const;
export type DurationSource = (typeof DURATION_SOURCE)[keyof typeof DURATION_SOURCE];

/** Normalized legacy obligation from a read-only Booking export taken at the migration boundary. */
export interface LegacyObligation {
  /** Stable legacy identity, e.g. `visit:<visitId>` or `booking:<bookingId>`; drives every derived id. */
  obligationId: string;
  kind: LegacyObligationKind;
  communityId: string;
  vendorId: string;
  customerId: string;
  planId?: string;
  visitId?: string;
  bookingId?: string;
  vehicleId?: string;
  paymentId?: string;
  paymentStatus: LegacyPaymentStatus;
  packageId?: string;
  packageRevision?: number;
  serviceId: string;
  billingCycle?: number;
  serviceDate?: string;
  windowStart?: string;
  windowEnd?: string;
  timezone?: string;
  durationMinutes?: number;
  durationSource?: DurationSource;
  /** Crew already assigned in the legacy system; preferred so execution history is kept. */
  assignedCrewId?: string;
  /** Number of legacy capacity debits recorded for this obligation (slot holds/allocations). */
  legacyDebitCount?: number;
}

export const MIGRATION_FINDING = {
  MISSING_DURATION: 'missingDuration',
  UNTRUSTED_DURATION: 'untrustedDuration',
  MISSING_SCHEDULE: 'missingSchedule',
  UNKNOWN_PAYMENT: 'unknownPayment',
  PENDING_PAYMENT: 'pendingPayment',
  ACTIVE_HOLD: 'activeHold',
  DUPLICATE_LEGACY_DEBIT: 'duplicateLegacyDebit',
  DUPLICATE_OBLIGATION: 'duplicateObligation',
  OUT_OF_SCOPE: 'outOfScope',
  TIMEZONE_MISMATCH: 'timezoneMismatch',
  NO_SUPPLY: 'noSupply',
  CAPACITY_DEFICIT: 'capacityDeficit',
  NOT_A_CAPACITY_OBLIGATION: 'notACapacityObligation',
} as const;
export type MigrationFindingCode = (typeof MIGRATION_FINDING)[keyof typeof MIGRATION_FINDING];

/** Findings that make a scope ineligible for activation until resolved operationally. */
export const BLOCKING_FINDINGS: ReadonlySet<MigrationFindingCode> = new Set<MigrationFindingCode>([
  MIGRATION_FINDING.MISSING_DURATION,
  MIGRATION_FINDING.UNTRUSTED_DURATION,
  MIGRATION_FINDING.UNKNOWN_PAYMENT,
  MIGRATION_FINDING.PENDING_PAYMENT,
  MIGRATION_FINDING.ACTIVE_HOLD,
  MIGRATION_FINDING.OUT_OF_SCOPE,
  MIGRATION_FINDING.TIMEZONE_MISMATCH,
  MIGRATION_FINDING.NO_SUPPLY,
  MIGRATION_FINDING.CAPACITY_DEFICIT,
]);

export interface MigrationFinding {
  obligationId: string;
  code: MigrationFindingCode;
  detail?: string;
}

export const OBLIGATION_DISPOSITION = {
  /** Consumes V2 crew minutes exactly once. */
  MIGRATE: 'migrate',
  /** Preserved and flagged; consumes nothing until scheduled. */
  PRESERVE: 'preserve',
  /** Cannot be migrated safely; blocks activation. */
  EXCEPTION: 'exception',
} as const;
export type ObligationDisposition = (typeof OBLIGATION_DISPOSITION)[keyof typeof OBLIGATION_DISPOSITION];

export interface ClassifiedObligation {
  obligation: LegacyObligation;
  disposition: ObligationDisposition;
  findings: MigrationFinding[];
}

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

function stableHash(value: string, length = 32): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

/** Deterministic V2 reservation that owns a migrated obligation; retries and re-runs can never mint another. */
export function migratedReservationId(obligationId: string): string {
  return `legacy-${stableHash(`obligation:${obligationId}`)}`;
}

export function migrationIdFor(scopeId: string, sourceSnapshotId: string, policyVersion = MIGRATION_POLICY_VERSION): string {
  return `mig-${stableHash(`${scopeId}|${sourceSnapshotId}|${policyVersion}`, 24)}`;
}

/**
 * Classifies every obligation and records findings. Duplicate legacy ids are
 * collapsed to the first occurrence so a double export never double-debits.
 */
export function classifyObligations(
  obligations: readonly LegacyObligation[],
  scope: { communityIds: readonly string[]; vendorIds?: readonly string[]; timezone?: string },
): ClassifiedObligation[] {
  const communities = new Set(scope.communityIds);
  const vendors = scope.vendorIds && scope.vendorIds.length > 0 ? new Set(scope.vendorIds) : undefined;
  const seen = new Set<string>();
  const classified: ClassifiedObligation[] = [];
  for (const obligation of [...obligations].sort((left, right) => (left.obligationId < right.obligationId ? -1 : left.obligationId > right.obligationId ? 1 : 0))) {
    const findings: MigrationFinding[] = [];
    const add = (code: MigrationFindingCode, detail?: string) => findings.push({ obligationId: obligation.obligationId, code, ...(detail ? { detail } : {}) });
    if (seen.has(obligation.obligationId)) {
      add(MIGRATION_FINDING.DUPLICATE_OBLIGATION);
      classified.push({ obligation, disposition: OBLIGATION_DISPOSITION.PRESERVE, findings });
      continue;
    }
    seen.add(obligation.obligationId);

    if (!communities.has(obligation.communityId) || (vendors && !vendors.has(obligation.vendorId))) add(MIGRATION_FINDING.OUT_OF_SCOPE);
    if ((obligation.legacyDebitCount ?? 0) > 1) add(MIGRATION_FINDING.DUPLICATE_LEGACY_DEBIT, `${obligation.legacyDebitCount} legacy debits`);

    if (obligation.kind === LEGACY_OBLIGATION_KIND.ACTIVE_HOLD) {
      add(MIGRATION_FINDING.ACTIVE_HOLD, 'resolve the payment attempt before cutover');
    }
    if (obligation.paymentStatus === LEGACY_PAYMENT_STATUS.UNKNOWN) add(MIGRATION_FINDING.UNKNOWN_PAYMENT);
    if (obligation.paymentStatus === LEGACY_PAYMENT_STATUS.PENDING && obligation.kind !== LEGACY_OBLIGATION_KIND.RENEWAL_RESERVED) {
      add(MIGRATION_FINDING.PENDING_PAYMENT);
    }
    const paid = obligation.paymentStatus === LEGACY_PAYMENT_STATUS.CAPTURED;
    const renewal = obligation.kind === LEGACY_OBLIGATION_KIND.RENEWAL_RESERVED;
    if (!paid && !renewal && obligation.paymentStatus === LEGACY_PAYMENT_STATUS.FAILED) {
      add(MIGRATION_FINDING.NOT_A_CAPACITY_OBLIGATION, 'failed payment holds no entitlement');
    }

    if (obligation.durationMinutes === undefined || !Number.isInteger(obligation.durationMinutes) || obligation.durationMinutes < 1) {
      add(MIGRATION_FINDING.MISSING_DURATION);
    } else if (obligation.durationSource !== DURATION_SOURCE.SNAPSHOT && obligation.durationSource !== DURATION_SOURCE.APPROVED_MAPPING) {
      add(MIGRATION_FINDING.UNTRUSTED_DURATION, 'duration must come from a snapshot or an approved mapping');
    }
    if (scope.timezone && obligation.timezone && obligation.timezone !== scope.timezone) add(MIGRATION_FINDING.TIMEZONE_MISMATCH);

    const scheduled =
      !!obligation.serviceDate &&
      CIVIL_DATE.test(obligation.serviceDate) &&
      !!obligation.windowStart &&
      !!obligation.windowEnd &&
      CLOCK.test(obligation.windowStart) &&
      CLOCK.test(obligation.windowEnd) &&
      obligation.windowStart < obligation.windowEnd;
    if (obligation.kind === LEGACY_OBLIGATION_KIND.UNSCHEDULED_ENTITLEMENT || (!scheduled && obligation.kind !== LEGACY_OBLIGATION_KIND.ACTIVE_HOLD)) {
      add(MIGRATION_FINDING.MISSING_SCHEDULE, 'preserved; capacity is taken when the visit is scheduled');
    }

    let disposition: ObligationDisposition;
    if (findings.some((finding) => BLOCKING_FINDINGS.has(finding.code))) disposition = OBLIGATION_DISPOSITION.EXCEPTION;
    else if (findings.some((finding) => finding.code === MIGRATION_FINDING.NOT_A_CAPACITY_OBLIGATION || finding.code === MIGRATION_FINDING.MISSING_SCHEDULE)) {
      disposition = OBLIGATION_DISPOSITION.PRESERVE;
    } else disposition = OBLIGATION_DISPOSITION.MIGRATE;
    classified.push({ obligation, disposition, findings });
  }
  return classified;
}

export interface BucketChoice {
  bucket: CapacityBucket;
  /** Minutes beyond the bucket's available minutes; recorded as deficit, never silently dropped. */
  deficitMinutes: number;
}

/**
 * Picks the one bucket a scheduled obligation consumes, on its existing date
 * and inside its existing customer window (never moving the customer). Prefers
 * the legacy-assigned crew, then a bucket that fits, then the bucket with the
 * most room (recording a deficit). Undefined means no supply on that date and
 * window at all.
 */
export function chooseBucket(obligation: LegacyObligation, buckets: readonly CapacityBucket[]): BucketChoice | undefined {
  const minutes = obligation.durationMinutes ?? 0;
  const candidates = buckets.filter(
    (bucket) =>
      bucket.date === obligation.serviceDate &&
      !bucket.retired &&
      bucket.localStartTime < (obligation.windowEnd ?? '') &&
      bucket.localEndTime > (obligation.windowStart ?? '') &&
      bucket.sellableMinutes > 0,
  );
  if (candidates.length === 0) return undefined;
  const room = (bucket: CapacityBucket) => Math.max(0, bucket.sellableMinutes - bucket.heldMinutes - bucket.soldMinutes);
  const order = (left: CapacityBucket, right: CapacityBucket) => {
    const crew = Number(right.crewId === obligation.assignedCrewId) - Number(left.crewId === obligation.assignedCrewId);
    if (crew !== 0) return crew;
    const fits = Number(room(right) >= minutes) - Number(room(left) >= minutes);
    if (fits !== 0) return fits;
    if (room(right) !== room(left)) return room(right) - room(left);
    return `${left.crewId}#${left.blockId}` < `${right.crewId}#${right.blockId}` ? -1 : 1;
  };
  const fitting = candidates.filter((bucket) => room(bucket) >= minutes && bucket.status !== BUCKET_STATUS.SALES_BLOCKED);
  const pool = fitting.length > 0 ? fitting : candidates;
  const bucket = [...pool].sort(order)[0];
  return { bucket, deficitMinutes: Math.max(0, minutes - room(bucket)) };
}
