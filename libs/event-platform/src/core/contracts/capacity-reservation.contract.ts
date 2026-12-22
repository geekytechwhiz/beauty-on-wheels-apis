/**
 * Booking ⇄ Availability sold-capacity contract (IAM-invoked Lambdas, no HTTP).
 *
 * Availability owns inventory and reservations; Booking owns checkout, payment
 * and visits. Every operation answers `{ data }` or `{ error }`. Availability
 * asserts its runtime constants and record shapes against this file in a
 * compile-time compatibility spec, so drift fails the build of the owner.
 */

export const CAPACITY_RESERVATION_OPERATION = {
  PREPARE: 'prepareCapacityAllocation',
  GET_MANIFEST: 'getCapacityAllocationManifest',
  HOLD: 'holdPlanCapacity',
  CONFIRM: 'confirmPlanCapacity',
  RELEASE: 'releasePlanCapacity',
  GET: 'getPlanCapacityReservation',
  LIST_ALLOCATIONS: 'getReservationAllocations',
  CONFIRM_RENEWAL_CYCLE: 'confirmRenewalCycle',
  RELEASE_RENEWAL_CYCLES: 'releaseRenewalCycles',
} as const;
export type CapacityReservationOperation =
  (typeof CAPACITY_RESERVATION_OPERATION)[keyof typeof CAPACITY_RESERVATION_OPERATION];

export const CAPACITY_RESERVATION_STATUS = {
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
export type CapacityReservationStatus = (typeof CAPACITY_RESERVATION_STATUS)[keyof typeof CAPACITY_RESERVATION_STATUS];

export const CAPACITY_ALLOCATION_STATUS = {
  HELD: 'held',
  CONFIRMED: 'confirmed',
  RENEWAL_RESERVED: 'renewalReserved',
  RELEASED: 'released',
  MIGRATED: 'migrated',
} as const;
export type CapacityAllocationStatus = (typeof CAPACITY_ALLOCATION_STATUS)[keyof typeof CAPACITY_ALLOCATION_STATUS];

export const CAPACITY_PAYMENT_ASSOCIATION = {
  NONE: 'none',
  CHECKOUT: 'checkout',
} as const;
export type CapacityPaymentAssociation = (typeof CAPACITY_PAYMENT_ASSOCIATION)[keyof typeof CAPACITY_PAYMENT_ASSOCIATION];

/** Reasons Booking may give when releasing a temporary hold. */
export const CAPACITY_RELEASE_REASON = {
  CHECKOUT_ABANDONED: 'checkoutAbandoned',
  PAYMENT_ORDER_FAILED: 'paymentOrderFailed',
  PAYMENT_CANCELLED: 'paymentCancelled',
  PAYMENT_FAILED: 'paymentFailed',
  OPERATIONAL: 'operational',
} as const;
export type CapacityReleaseReason = (typeof CAPACITY_RELEASE_REASON)[keyof typeof CAPACITY_RELEASE_REASON];

export const CAPACITY_RENEWAL_RELEASE_REASON = {
  RENEWAL_NOT_PAID: 'renewalNotPaid',
  AUTO_RENEW_DISABLED: 'autoRenewDisabled',
  PLAN_CANCELLED: 'planCancelled',
  OPERATIONAL: 'operational',
} as const;
export type CapacityRenewalReleaseReason =
  (typeof CAPACITY_RENEWAL_RELEASE_REASON)[keyof typeof CAPACITY_RENEWAL_RELEASE_REASON];

/** What Booking reports about money for a checkout attempt (hold expiry safety). */
export const CAPACITY_PAYMENT_DISPOSITION = {
  NO_PAYMENT_INITIATED: 'noPaymentInitiated',
  FAILED: 'failed',
  PENDING: 'pending',
  CAPTURED: 'captured',
  UNKNOWN: 'unknown',
} as const;
export type CapacityPaymentDisposition = (typeof CAPACITY_PAYMENT_DISPOSITION)[keyof typeof CAPACITY_PAYMENT_DISPOSITION];

/** Error codes Booking branches on. Others are treated as opaque rejections. */
export const CAPACITY_CONTRACT_ERROR = {
  CAPACITY_UNAVAILABLE: 'CAPACITY_UNAVAILABLE',
  RESERVATIONS_DISABLED: 'RESERVATIONS_DISABLED',
  RESERVATION_NOT_FOUND: 'RESERVATION_NOT_FOUND',
  RESERVATION_IN_PROGRESS: 'RESERVATION_IN_PROGRESS',
  RESERVATION_EXPIRED: 'RESERVATION_EXPIRED',
  RESERVATION_ALREADY_CONFIRMED: 'RESERVATION_ALREADY_CONFIRMED',
  RESERVATION_RELEASED: 'RESERVATION_RELEASED',
  RESERVATION_FAILED: 'RESERVATION_FAILED',
  PAYMENT_ATTEMPT_ALREADY_RESERVED: 'PAYMENT_ATTEMPT_ALREADY_RESERVED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  RECONCILIATION_REQUIRED: 'RECONCILIATION_REQUIRED',
  RENEWAL_CYCLE_NOT_RESERVED: 'RENEWAL_CYCLE_NOT_RESERVED',
  RENEWAL_CYCLE_RELEASED: 'RENEWAL_CYCLE_RELEASED',
  DEPENDENCY_UNAVAILABLE: 'DEPENDENCY_UNAVAILABLE',
  /** Phase 6: the community's activation scope is not selling through V2 right now (migrating, paused). */
  CAPACITY_SALES_CLOSED: 'CAPACITY_SALES_CLOSED',
} as const;

/** Phase 6 engine routing answered by Availability's activation registry. */
export interface CapacityEngineRoute {
  engine: 'legacy' | 'v2' | 'closed';
  scopeId?: string;
  state?: string;
  activationVersion?: number;
}

export interface CapacityInternalError {
  code: string;
  message: string;
  statusCode: number;
  retryable?: boolean;
  details?: Record<string, unknown>;
}

export type CapacityInternalResponse<T> = { data: T } | { error: CapacityInternalError };

export interface CapacityPrepareRequest {
  planId: string;
  customerId: string;
  communityId: string;
  offeringId: string;
  offeringRevision?: number;
  vehicleType: string;
  visitWindowId: string;
  /** YYYY-MM-DD in the pool timezone. */
  planningStartDate: string;
  autoRenew: boolean;
  idempotencyKey: string;
  correlationId?: string;
}

export interface CapacityManifestBillingCycle {
  billingCycle: number;
  startDate: string;
  endDateExclusive: string;
  serviceOccurrences: number;
  crewMinutes: number;
}

export interface CapacityManifestVisitWindow {
  visitWindowId: string;
  label: string;
  allDay: boolean;
  startTime?: string;
  endTime?: string;
  preferredDays: string[];
}

export interface CapacityManifest {
  manifestId: string;
  manifestVersion: number;
  planId: string;
  customerId: string;
  communityId: string;
  offeringId: string;
  offeringRevision: number;
  vehicleType: string;
  visitWindow: CapacityManifestVisitWindow;
  timezone: string;
  billingPeriod: string;
  autoRenew: boolean;
  planningStartDate: string;
  planningEndDateExclusive: string;
  billingCycleCount: number;
  billingCycles: CapacityManifestBillingCycle[];
  totalServiceOccurrences: number;
  totalCrewMinutes: number;
  vendorId: string;
  capacityPoolId: string;
  lineCount: number;
  checksum: string;
}

export interface CapacityManifestBucketAllocation {
  capacityPoolId: string;
  date: string;
  crewId: string;
  blockId: string;
  crewMinutes: number;
}

export interface CapacityManifestLine {
  manifestId: string;
  ordinal: number;
  allocationLineId: string;
  occurrenceId: string;
  billingCycle: number;
  cycleOccurrence: number;
  serviceId: string;
  serviceDate: string;
  visitWindowId: string;
  vendorId: string;
  capacityPoolId: string;
  crewResourceId: string;
  requiredCrewMinutes: number;
}

export interface CapacityManifestWithLines {
  manifest: CapacityManifest;
  lines: CapacityManifestLine[];
}

export interface CapacityHoldRequest {
  manifestId: string;
  manifestChecksum: string;
  planId: string;
  customerId: string;
  paymentAttemptId: string;
  paymentAssociation: CapacityPaymentAssociation;
  idempotencyKey: string;
  correlationId?: string;
}

export interface CapacityConfirmRequest {
  reservationId: string;
  paymentAttemptId: string;
  confirmationReference: string;
  /** Consecutive cycles from 1; unpaid cycles become renewal-reserved. */
  paidBillingCycles: number[];
  idempotencyKey: string;
}

export interface CapacityReleaseRequest {
  reservationId: string;
  paymentAttemptId: string;
  reason: CapacityReleaseReason;
  idempotencyKey: string;
}

export interface CapacityRenewalConfirmRequest {
  reservationId: string;
  billingCycle: number;
  confirmationReference: string;
  idempotencyKey: string;
}

export interface CapacityRenewalReleaseRequest {
  reservationId: string;
  fromBillingCycle: number;
  reason: CapacityRenewalReleaseReason;
  idempotencyKey: string;
}

export interface CapacityReservation {
  reservationId: string;
  status: CapacityReservationStatus;
  planId: string;
  customerId: string;
  paymentAttemptId: string;
  paymentAssociation: CapacityPaymentAssociation;
  manifestId: string;
  manifestVersion: number;
  manifestChecksum: string;
  vendorId: string;
  capacityPoolId: string;
  billingCycleCount: number;
  expectedAllocations: number;
  requiredCrewMinutes: number;
  heldMinutes: number;
  confirmedMinutes: number;
  renewalReservedMinutes: number;
  releasedMinutes: number;
  holdExpiresAt?: string;
  paidBillingCycles?: number[];
  confirmationReference?: string;
  failureCode?: string;
  renewalReleasedFromCycle?: number;
  version: number;
}

export interface CapacityReservationAllocation {
  reservationId: string;
  ordinal: number;
  part: number;
  allocationLineId: string;
  occurrenceId: string;
  billingCycle: number;
  serviceId: string;
  serviceDate: string;
  capacityPoolId: string;
  date: string;
  crewId: string;
  blockId: string;
  crewMinutes: number;
  status: CapacityAllocationStatus;
}

/** Booking-owned: `getPlanPaymentDisposition` (IAM invoke, Availability is the caller). */
export const PLAN_PAYMENT_DISPOSITION_OPERATION = 'getPlanPaymentDisposition' as const;

export interface PlanPaymentDispositionRequest {
  paymentAttemptId: string;
  correlationId?: string;
}

export interface PlanPaymentDispositionResult {
  paymentAttemptId: string;
  disposition: CapacityPaymentDisposition;
  observedAt: string;
}
