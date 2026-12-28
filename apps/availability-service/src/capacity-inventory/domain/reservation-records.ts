import type { ServiceRecurrence } from '@api-hub/event-platform';

import type {
  AllocationStatus,
  BillingPeriod,
  ManifestStatus,
  MigrationStatus,
  PaymentAssociation,
  PaymentDisposition,
  ReleaseReason,
  RenewalOperationKind,
  RenewalReleaseReason,
  ReservationExecutionMode,
  ReservationStatus,
  SupplyFenceStatus,
  WorkflowOperation,
} from './reservation-constants';

/** One bucket share of a service occurrence. */
export interface BucketAllocation {
  capacityPoolId: string;
  date: string;
  crewId: string;
  blockId: string;
  localStartTime: string;
  localEndTime: string;
  crewMinutes: number;
  /** Bucket `inventoryRevision` the plan was computed against; the hold requires it unchanged. */
  expectedSupplyRevision: number;
  /** True when the occurrence continues into the next contiguous block (claims the boundary). */
  spanOut: boolean;
  /**
   * First part of an occurrence on workforce-based supply: the commitment whose daily visit
   * count it uses. `maxVisitsPerDay` is enforced when present; renewals are only counted.
   */
  commercial?: { commitmentId: string; maxVisitsPerDay?: number };
}

/** Immutable planned service occurrence (`CAPACITY_MANIFEST#{id}` / `LINE#{ordinal}`). */
export interface AllocationManifestLine {
  manifestId: string;
  ordinal: number;
  allocationLineId: string;
  /** Stable for (plan, service, originally planned date): survives re-preparation and rescheduling. */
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
  bucketAllocations: BucketAllocation[];
}

export interface ManifestServiceSnapshot {
  serviceId: string;
  name: string;
  visitsPerPeriod: number;
  /** Catalog per-visit duration at preparation; later Catalog changes never alter this manifest. */
  durationMinutes: number;
  requiredWorkers?: number;
  /** Admin rule at preparation. Absent = `visitsPerPeriod` visits per cycle. */
  recurrence?: ServiceRecurrence;
}

export interface ManifestBillingCycle {
  billingCycle: number;
  startDate: string;
  endDateExclusive: string;
  serviceOccurrences: number;
  crewMinutes: number;
}

export interface ManifestVisitWindow {
  visitWindowId: string;
  label: string;
  allDay: boolean;
  startTime?: string;
  endTime?: string;
  preferredDays: string[];
}

/** Immutable manifest header (`CAPACITY_MANIFEST#{id}` / `META`). Advisory until a hold succeeds. */
export interface AllocationManifest {
  manifestId: string;
  manifestVersion: number;
  schemaVersion: number;
  status: ManifestStatus;
  planId: string;
  customerId: string;
  communityId: string;
  offeringId: string;
  offeringRevision: number;
  vehicleType: string;
  visitWindow: ManifestVisitWindow;
  timezone: string;
  billingPeriod: BillingPeriod;
  autoRenew: boolean;
  planningStartDate: string;
  planningEndDateExclusive: string;
  billingCycleCount: number;
  billingCycles: ManifestBillingCycle[];
  /** Days after the last complete billing cycle that the horizon does not plan (product decision pending). */
  unplannedTrailingDays: number;
  services: ManifestServiceSnapshot[];
  totalServiceOccurrences: number;
  totalCrewMinutes: number;
  vendorId: string;
  capacityPoolId: string;
  /** Pool inventory revision the plan read; the hold requires the pool to still publish it. */
  sourceInventoryRevision: number;
  distinctCrewCount: number;
  lineCount: number;
  checksum: string;
  requestChecksum: string;
  correlationId?: string;
  createdAt: string;
}

export interface ReservationCounters {
  heldMinutes: number;
  confirmedMinutes: number;
  renewalReservedMinutes: number;
  releasedMinutes: number;
  heldAllocations: number;
  confirmedAllocations: number;
  renewalReservedAllocations: number;
  releasedAllocations: number;
}

/** Reservation header (`CAPACITY_RESERVATION#{id}` / `META`). The single authority for lifecycle state. */
export interface PlanCapacityReservation extends ReservationCounters {
  reservationId: string;
  schemaVersion: number;
  executionMode: ReservationExecutionMode;
  /** Phase 6: scope and activation version the hold was fenced against (absent for unenrolled shadow pools). */
  activationScopeId?: string;
  activationVersion?: number;
  manifestId: string;
  manifestVersion: number;
  manifestChecksum: string;
  planId: string;
  customerId: string;
  paymentAttemptId: string;
  paymentAssociation: PaymentAssociation;
  requestChecksum: string;
  correlationId: string;
  communityId: string;
  vendorId: string;
  capacityPoolId: string;
  sourceInventoryRevision: number;
  status: ReservationStatus;
  expectedOccurrences: number;
  expectedAllocations: number;
  requiredCrewMinutes: number;
  billingCycleCount: number;
  chunkCount: number;
  /** Chunks completed by the current operation (reset when an operation starts). */
  appliedChunks: number;
  workflowOperation?: WorkflowOperation;
  operationId?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  /** Hard deadline for the hold workflow to reach `held`; past it, recovery compensates. */
  workflowDeadlineAt: string;
  holdExpiresAt?: string;
  /** When expiry was deferred (payment disposition not verifiable), the next time to re-check. */
  nextExpiryCheckAt?: string;
  heldAt?: string;
  confirmationReference?: string;
  confirmIdempotencyKeyHash?: string;
  paidBillingCycles?: number[];
  confirmedAt?: string;
  releaseReason?: ReleaseReason;
  releaseIdempotencyKeyHash?: string;
  releasedAt?: string;
  expiredAt?: string;
  lastPaymentDisposition?: PaymentDisposition;
  failureCode?: string;
  failureReason?: string;
  failedAt?: string;
  reconciliationReason?: string;
  /** In-flight renewal cycle operation; one at a time per reservation. */
  renewalOperation?: RenewalOperation;
  /** Guard copy of `renewalOperation.idempotencyKeyHash`, checked by every renewal chunk. */
  renewalOperationKeyHash?: string;
  renewalLeaseExpiresAt?: string;
  renewalAppliedChunks?: number;
  /** Renewal cycles converted to paid, keyed by billing cycle. */
  renewalConfirmations?: Record<string, { confirmationReference: string; idempotencyKeyHash: string; confirmedAt: string }>;
  /** First billing cycle whose renewal-reserved capacity was given back; later cycles can no longer be confirmed. */
  renewalReleasedFromCycle?: number;
  renewalReleaseReason?: RenewalReleaseReason;
  renewalReleaseIdempotencyKeyHash?: string;
  /** Set when the plan was cancelled: paid capacity was given back from this date too. */
  releasedFromDate?: string;
  /** Weekday changes, oldest first. Cycles before the first one use the original manifest's days. */
  scheduleRevisions?: ScheduleRevision[];
  /** Cycles reserved after the first horizon, oldest first. Each has its own manifest. */
  renewalExtensions?: RenewalExtension[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface RenewalExtension {
  billingCycle: number;
  startDate: string;
  endDateExclusive: string;
  manifestId: string;
}

export interface ScheduleRevision {
  revision: number;
  fromBillingCycle: number;
  preferredDays: string[];
  revisedAt: string;
}

/** Weekdays a billing cycle is planned on: the latest revision that covers it, otherwise the days bought. */
export function preferredDaysForCycle(
  reservation: Pick<PlanCapacityReservation, 'scheduleRevisions'>,
  billingCycle: number,
  boughtDays: readonly string[],
): readonly string[] {
  return (reservation.scheduleRevisions ?? []).filter((item) => item.fromBillingCycle <= billingCycle).pop()?.preferredDays ?? boughtDays;
}

/** Manifest that planned a billing cycle: an extension's own, otherwise the original. */
export function manifestIdForCycle(
  reservation: Pick<PlanCapacityReservation, 'manifestId' | 'renewalExtensions'>,
  billingCycle: number,
): string {
  return reservation.renewalExtensions?.find((item) => item.billingCycle === billingCycle)?.manifestId ?? reservation.manifestId;
}

export interface RenewalOperation {
  kind: RenewalOperationKind;
  billingCycle: number;
  idempotencyKeyHash: string;
  confirmationReference?: string;
  reason?: RenewalReleaseReason;
  /** Plan release only: first date given back, and visits left alone. */
  fromDate?: string;
  keepOrdinals?: number[];
  startedAt: string;
}

/**
 * Inventory ownership (`CAPACITY_RESERVATION#{id}` / `ALLOC#{ordinal}#{part}`): the
 * minutes this reservation holds or has sold in one bucket. Written in the same
 * transaction as the bucket balance change, so bucket held/sold always equals the
 * sum of active ownership records (plus any unreconciled legacy demand).
 */
export interface ReservationAllocation {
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
  expectedSupplyRevision: number;
  spanOut: boolean;
  chunkIndex: number;
  status: AllocationStatus;
  migrationId?: string;
  /** Commitment whose daily commercial count this visit uses (first part of the visit only). */
  commercialCommitmentId?: string;
  version: number;
  updatedAt: string;
}

/** Durable proof a chunk of an operation was applied (`CHUNK#{operation}#{operationId}#{index}`). */
export interface ReservationWorkflowChunk {
  reservationId: string;
  workflowOperation: WorkflowOperation;
  operationId: string;
  chunkIndex: number;
  allocations: number;
  crewMinutes: number;
  appliedAt: string;
}

export interface CapacityIdempotencyRecord {
  scope: string;
  keyHash: string;
  requestChecksum: string;
  resourceId: string;
  createdAt: string;
}

export interface SupplyChangeFence {
  fenceId: string;
  capacityPoolId: string;
  commitmentId: string;
  expectedCommitmentVersion: number;
  affectedCrewIds: string[];
  fromDate: string;
  toDate: string;
  status: SupplyFenceStatus;
  requestChecksum: string;
  correlationId?: string;
  expiresAt: string;
  acquiredAt: string;
  releasedAt?: string;
  version: number;
}

export interface AllocationMigration {
  migrationId: string;
  reservationId: string;
  ordinal: number;
  part: number;
  status: MigrationStatus;
  fromBucket: Pick<BucketAllocation, 'capacityPoolId' | 'date' | 'crewId' | 'blockId'>;
  toBucket: Pick<BucketAllocation, 'capacityPoolId' | 'date' | 'crewId' | 'blockId'>;
  crewMinutes: number;
  allocationStatus: AllocationStatus;
  reason: string;
  recordedAt: string;
}
