/**
 * Phase 3 reservation engine wire values (camelCase). Error codes are
 * SCREAMING_SNAKE machine codes, matching existing platform error codes.
 */

export const MANIFEST_STATUS = {
  PREPARED: 'prepared',
} as const;
export type ManifestStatus = (typeof MANIFEST_STATUS)[keyof typeof MANIFEST_STATUS];

export const RESERVATION_STATUS = {
  HOLDING: 'holding',
  HELD: 'held',
  CONFIRMING: 'confirming',
  CONFIRMED: 'confirmed',
  RELEASING: 'releasing',
  RELEASED: 'released',
  EXPIRING: 'expiring',
  EXPIRED: 'expired',
  COMPENSATING: 'compensating',
  FAILED: 'failed',
  RECONCILIATION_REQUIRED: 'reconciliationRequired',
} as const;
export type ReservationStatus = (typeof RESERVATION_STATUS)[keyof typeof RESERVATION_STATUS];

/** States owned by a running workflow (lease + operation); never mutated by another operation. */
export const IN_PROGRESS_RESERVATION_STATUSES: readonly ReservationStatus[] = [
  RESERVATION_STATUS.HOLDING,
  RESERVATION_STATUS.CONFIRMING,
  RESERVATION_STATUS.RELEASING,
  RESERVATION_STATUS.EXPIRING,
  RESERVATION_STATUS.COMPENSATING,
];

export const TERMINAL_RESERVATION_STATUSES: readonly ReservationStatus[] = [
  RESERVATION_STATUS.CONFIRMED,
  RESERVATION_STATUS.RELEASED,
  RESERVATION_STATUS.EXPIRED,
  RESERVATION_STATUS.FAILED,
];

/** Allowed transitions. Every transition is also a conditional write on the current status. */
export const RESERVATION_TRANSITIONS: Readonly<Record<ReservationStatus, readonly ReservationStatus[]>> = {
  holding: ['held', 'compensating', 'reconciliationRequired'],
  held: ['confirming', 'releasing', 'expiring'],
  confirming: ['confirmed', 'reconciliationRequired'],
  confirmed: [],
  releasing: ['released', 'reconciliationRequired'],
  released: [],
  expiring: ['expired', 'reconciliationRequired'],
  expired: [],
  compensating: ['failed', 'reconciliationRequired'],
  failed: [],
  reconciliationRequired: ['compensating', 'confirming', 'releasing', 'expiring'],
};

export function canTransition(from: ReservationStatus, to: ReservationStatus): boolean {
  return RESERVATION_TRANSITIONS[from].includes(to);
}

export const WORKFLOW_OPERATION = {
  HOLD: 'hold',
  CONFIRM: 'confirm',
  RELEASE: 'release',
  EXPIRE: 'expire',
  COMPENSATE: 'compensate',
} as const;
export type WorkflowOperation = (typeof WORKFLOW_OPERATION)[keyof typeof WORKFLOW_OPERATION];

/**
 * Ownership classification of one allocation (reservation line × bucket).
 * `confirmed` = paid billing cycle; `renewalReserved` = future unpaid cycle of an
 * auto-renew plan. Both count in bucket `soldMinutes` exactly once.
 */
export const ALLOCATION_STATUS = {
  HELD: 'held',
  CONFIRMED: 'confirmed',
  RENEWAL_RESERVED: 'renewalReserved',
  RELEASED: 'released',
  MIGRATED: 'migrated',
} as const;
export type AllocationStatus = (typeof ALLOCATION_STATUS)[keyof typeof ALLOCATION_STATUS];

export const RELEASE_REASON = {
  CHECKOUT_ABANDONED: 'checkoutAbandoned',
  PAYMENT_ORDER_FAILED: 'paymentOrderFailed',
  PAYMENT_CANCELLED: 'paymentCancelled',
  PAYMENT_FAILED: 'paymentFailed',
  HOLD_EXPIRED: 'holdExpired',
  COMPENSATION: 'compensation',
  OPERATIONAL: 'operational',
} as const;
export type ReleaseReason = (typeof RELEASE_REASON)[keyof typeof RELEASE_REASON];

/** Reasons a caller may pass to the generic temporary-hold release operation. */
export const CALLER_RELEASE_REASONS: readonly ReleaseReason[] = [
  RELEASE_REASON.CHECKOUT_ABANDONED,
  RELEASE_REASON.PAYMENT_ORDER_FAILED,
  RELEASE_REASON.PAYMENT_CANCELLED,
  RELEASE_REASON.PAYMENT_FAILED,
  RELEASE_REASON.OPERATIONAL,
];

/** Renewal-reserved cycle operations on a confirmed reservation. */
export const RENEWAL_OPERATION = {
  CONFIRM_CYCLE: 'confirmCycle',
  RELEASE_CYCLES: 'releaseCycles',
  RELEASE_PLAN: 'releasePlan',
} as const;
export type RenewalOperationKind = (typeof RENEWAL_OPERATION)[keyof typeof RENEWAL_OPERATION];

/** Why unpaid future cycles give their renewal-reserved capacity back. */
export const RENEWAL_RELEASE_REASON = {
  RENEWAL_NOT_PAID: 'renewalNotPaid',
  AUTO_RENEW_DISABLED: 'autoRenewDisabled',
  PLAN_CANCELLED: 'planCancelled',
  OPERATIONAL: 'operational',
} as const;
export type RenewalReleaseReason = (typeof RENEWAL_RELEASE_REASON)[keyof typeof RENEWAL_RELEASE_REASON];

/**
 * Whether money may be in flight for a hold. `none` holds (non-payment test
 * workflows) may be expired freely; `checkout` holds need a verified payment
 * disposition before expiry may release them.
 */
export const PAYMENT_ASSOCIATION = {
  NONE: 'none',
  CHECKOUT: 'checkout',
} as const;
export type PaymentAssociation = (typeof PAYMENT_ASSOCIATION)[keyof typeof PAYMENT_ASSOCIATION];

export const PAYMENT_DISPOSITION = {
  NO_PAYMENT_INITIATED: 'noPaymentInitiated',
  FAILED: 'failed',
  PENDING: 'pending',
  CAPTURED: 'captured',
  UNKNOWN: 'unknown',
} as const;
export type PaymentDisposition = (typeof PAYMENT_DISPOSITION)[keyof typeof PAYMENT_DISPOSITION];

/**
 * `disabled`: no reservation writes at all (default everywhere).
 * `nonProduction`: holds run only against shadow pools, for verification; refused
 * at startup on production stages. Live (authoritative) selling is not available in Phase 3.
 */
export const RESERVATION_EXECUTION_MODE = {
  DISABLED: 'disabled',
  NON_PRODUCTION: 'nonProduction',
  /** Holds only on pools whose Phase 6 activation scope is authoritative. */
  SCOPED: 'scoped',
} as const;
export type ReservationExecutionMode =
  (typeof RESERVATION_EXECUTION_MODE)[keyof typeof RESERVATION_EXECUTION_MODE];

export const SUPPLY_FENCE_STATUS = {
  ACTIVE: 'active',
  APPLIED: 'applied',
  ABORTED: 'aborted',
  EXPIRED: 'expired',
} as const;
export type SupplyFenceStatus = (typeof SUPPLY_FENCE_STATUS)[keyof typeof SUPPLY_FENCE_STATUS];

export const MIGRATION_STATUS = {
  COMPLETED: 'completed',
  REJECTED: 'rejected',
} as const;
export type MigrationStatus = (typeof MIGRATION_STATUS)[keyof typeof MIGRATION_STATUS];

export const BILLING_PERIOD = {
  ONE_TIME: 'oneTime',
  WEEKLY: 'weekly',
  MONTHLY: 'monthly',
  YEARLY: 'yearly',
} as const;
export type BillingPeriod = (typeof BILLING_PERIOD)[keyof typeof BILLING_PERIOD];

export const RESERVATION_SCHEMA_VERSION = 1;
export const MANIFEST_SCHEMA_VERSION = 1;

/** Upper bound on service occurrences in one manifest (6 months of daily visits ≈ 184). */
export const MAX_MANIFEST_OCCURRENCES = 400;

/** Bucket writes + ownership writes per chunk; leaves room for guard, pool and checkpoint actions (limit 100). */
export const MAX_CHUNK_WRITE_ACTIONS = 90;

/** Candidate pools evaluated per planning request (bounded search). */
export const MAX_CANDIDATE_POOLS = 10;
