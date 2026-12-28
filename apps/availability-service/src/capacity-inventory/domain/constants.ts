/**
 * Capacity inventory wire values (camelCase). Dynamo `entityType` discriminators
 * stay PascalCase per the platform wire-format rule.
 */

export const CAPACITY_UNIT = {
  CREW_MINUTES: 'crewMinutes',
} as const;

/**
 * LEGACY: exact-time slots and community visits remain the sales authority.
 * SHADOW: crew-minute inventory is generated for inspection only.
 * AUTHORITATIVE: crew-minute inventory backs live sales (Phase 3+ gates required).
 */
export const INVENTORY_MODE = {
  LEGACY: 'legacy',
  SHADOW: 'shadow',
  AUTHORITATIVE: 'authoritative',
} as const;
export type InventoryMode = (typeof INVENTORY_MODE)[keyof typeof INVENTORY_MODE];

export const GENERATION_STATUS = {
  PENDING: 'pending',
  GENERATING: 'generating',
  VALIDATING: 'validating',
  READY: 'ready',
  FAILED_RETRYABLE: 'failedRetryable',
  FAILED_PERMANENT: 'failedPermanent',
  SUPERSEDED: 'superseded',
  RECONCILIATION_REQUIRED: 'reconciliationRequired',
} as const;
export type GenerationStatus = (typeof GENERATION_STATUS)[keyof typeof GENERATION_STATUS];

export const ACTIVE_GENERATION_STATUSES: readonly GenerationStatus[] = [
  GENERATION_STATUS.PENDING,
  GENERATION_STATUS.GENERATING,
  GENERATION_STATUS.VALIDATING,
  GENERATION_STATUS.FAILED_RETRYABLE,
];

export const TERMINAL_GENERATION_STATUSES: readonly GenerationStatus[] = [
  GENERATION_STATUS.READY,
  GENERATION_STATUS.FAILED_PERMANENT,
  GENERATION_STATUS.SUPERSEDED,
  GENERATION_STATUS.RECONCILIATION_REQUIRED,
];

/** Pool-level readiness exposed to readers. */
export const POOL_GENERATION_STATUS = {
  NOT_GENERATED: 'notGenerated',
  GENERATING: 'generating',
  READY: 'ready',
  FAILED: 'failed',
} as const;
export type PoolGenerationStatus = (typeof POOL_GENERATION_STATUS)[keyof typeof POOL_GENERATION_STATUS];

export const BUCKET_STATUS = {
  ACTIVE: 'active',
  SALES_BLOCKED: 'salesBlocked',
  CLOSED: 'closed',
  CANCELLED: 'cancelled',
  OVERCOMMITTED: 'overcommitted',
  SUPERSEDED: 'superseded',
} as const;
export type BucketStatus = (typeof BUCKET_STATUS)[keyof typeof BUCKET_STATUS];

export const BLOCK_REASON = {
  COMMITMENT_SALES_BLOCKED: 'commitmentSalesBlocked',
  COMMITMENT_CANCELLED: 'commitmentCancelled',
  SUPPLY_REMOVED: 'supplyRemoved',
  PENDING_ALLOCATION_MIGRATION: 'pendingAllocationMigration',
  DEMAND_EXCEEDS_SUPPLY: 'demandExceedsSupply',
  /** Two commitments claim the same crew-minutes on this crew-date; no new sales until resolved. */
  SUPPLY_CONFLICT: 'supplyConflict',
} as const;
export type BlockReason = (typeof BLOCK_REASON)[keyof typeof BLOCK_REASON];

export const CONTRIBUTOR_STATUS = {
  ACTIVE: 'active',
  CANCELLED: 'cancelled',
} as const;
export type ContributorStatus = (typeof CONTRIBUTOR_STATUS)[keyof typeof CONTRIBUTOR_STATUS];

export const COMMITMENT_PROCESSING_STATUS = {
  PENDING: 'pending',
  APPLIED: 'applied',
  INTEGRITY_CONFLICT: 'integrityConflict',
} as const;
export type CommitmentProcessingStatus =
  (typeof COMMITMENT_PROCESSING_STATUS)[keyof typeof COMMITMENT_PROCESSING_STATUS];

export const CONFLICT_KIND = {
  OVERCOMMITTED: 'overcommitted',
  SUPPLY_INTEGRITY: 'supplyIntegrity',
  DUPLICATE_CREW_CONTRIBUTION: 'duplicateCrewContribution',
  BLOCK_LAYOUT_CHANGED: 'blockLayoutChanged',
  POOL_MISMATCH: 'poolMismatch',
  GENERATION_FAILED: 'generationFailed',
  CONTRIBUTOR_LIMIT: 'contributorLimit',
  INSUFFICIENT_REPLACEMENT_CAPACITY: 'insufficientReplacementCapacity',
  MISSING_ALLOCATION_OWNERSHIP: 'missingAllocationOwnership',
  RESERVATION_BALANCE_DRIFT: 'reservationBalanceDrift',
  PENDING_ALLOCATION_MIGRATION: 'pendingAllocationMigration',
  UNRESOLVED_LEGACY_OBLIGATIONS: 'unresolvedLegacyObligations',
  STUCK_SUPPLY_FENCE: 'stuckSupplyFence',
  RESERVATION_WORKFLOW: 'reservationWorkflow',
  /** Paid demand on a date that the remaining workforce of the team cannot serve. */
  CAPACITY_SHORTFALL: 'capacityShortfall',
} as const;
export type ConflictKind = (typeof CONFLICT_KIND)[keyof typeof CONFLICT_KIND];

export const CONFLICT_STATUS = {
  OPEN: 'open',
  /** Seen by an operator; the underlying deficit is still unresolved and still blocks sales. */
  ACKNOWLEDGED: 'acknowledged',
  RESOLVED: 'resolved',
} as const;
export type ConflictStatus = (typeof CONFLICT_STATUS)[keyof typeof CONFLICT_STATUS];

/**
 * Whether existing customer obligations (legacy slots, community visits, Vendor
 * sold-capacity claims) have been migrated into crew-minute balances. Phase 2
 * never reconciles them, so held/sold balances are not proof of zero demand.
 */
export const OBLIGATION_COVERAGE = {
  NOT_RECONCILED: 'notReconciled',
  RECONCILED: 'reconciled',
} as const;
export type ObligationCoverage = (typeof OBLIGATION_COVERAGE)[keyof typeof OBLIGATION_COVERAGE];

export const DATE_CAPACITY_STATE = {
  SUPPLIED: 'supplied',
  ZERO_SUPPLY: 'zeroSupply',
  NOT_GENERATED: 'notGenerated',
} as const;
export type DateCapacityState = (typeof DATE_CAPACITY_STATE)[keyof typeof DATE_CAPACITY_STATE];

export const SNAPSHOT_SOURCE = {
  EVENT: 'event',
  VENDOR_API: 'vendorApi',
} as const;
export type SnapshotSource = (typeof SNAPSHOT_SOURCE)[keyof typeof SNAPSHOT_SOURCE];

export const ADJUSTMENT_KIND = {
  CREATED: 'created',
  INCREASED: 'increased',
  REDUCED: 'reduced',
  RETIRED: 'retired',
  STATUS_CHANGED: 'statusChanged',
} as const;
export type AdjustmentKind = (typeof ADJUSTMENT_KIND)[keyof typeof ADJUSTMENT_KIND];

export const SUPPLY_ASSESSMENT_OUTCOME = {
  NO_REDUCTION: 'noReduction',
  REDUCTION_SAFE: 'reductionSafe',
  INDETERMINATE: 'indeterminate',
  DEFICIT: 'deficit',
  NOT_READY: 'notReady',
} as const;
export type SupplyAssessmentOutcome =
  (typeof SUPPLY_ASSESSMENT_OUTCOME)[keyof typeof SUPPLY_ASSESSMENT_OUTCOME];

export const CAPACITY_ENTITY = {
  POOL: 'CapacityPool',
  POOL_POINTER: 'CapacityPoolPointer',
  CONTRIBUTOR: 'CapacityPoolContributor',
  COMMITMENT_STATE: 'CapacityCommitmentState',
  SUPPLY_SNAPSHOT: 'CapacitySupplySnapshot',
  BUCKET: 'CapacityBucket',
  COMMERCIAL_USAGE: 'CapacityCommercialUsage',
  GENERATION_JOB: 'CapacityGenerationJob',
  GENERATION_CHUNK: 'CapacityGenerationChunk',
  ADJUSTMENT: 'CapacityAdjustment',
  CONFLICT: 'CapacityConflict',
  MANIFEST: 'AllocationManifest',
  MANIFEST_LINE: 'AllocationManifestLine',
  RESERVATION: 'PlanCapacityReservation',
  RESERVATION_ALLOCATION: 'ReservationAllocationLine',
  RESERVATION_CHUNK: 'ReservationWorkflowChunk',
  RESERVATION_PLAN_POINTER: 'PlanReservationPointer',
  RESERVATION_ATTEMPT_POINTER: 'PaymentAttemptReservationPointer',
  IDEMPOTENCY: 'CapacityIdempotency',
  SUPPLY_FENCE: 'SupplyChangeFence',
  MIGRATION: 'AllocationMigration',
  PACKAGE_AVAILABILITY_PROJECTION: 'PackageAvailabilityProjection',
  AVAILABILITY_WATERMARK: 'InventoryAvailabilityWatermark',
  AVAILABILITY_FANOUT_TASK: 'AvailabilityInvalidationFanOut',
  AVAILABILITY_COMMUNITY: 'AvailabilityCommunityRegistration',
  AVAILABILITY_RECONCILE_CURSOR: 'AvailabilityReconcileCursor',
  ACTIVATION_SCOPE: 'CapacityActivationScope',
  ACTIVATION_HISTORY: 'CapacityActivationHistory',
  ACTIVATION_COMMUNITY: 'CapacityActivationCommunity',
  ACTIVATION_VENDOR: 'CapacityActivationVendor',
  POOL_ACTIVATION: 'CapacityPoolActivation',
  MIGRATION_RUN: 'CapacityMigrationRun',
  MIGRATION_OBLIGATION: 'CapacityMigrationObligation',
} as const;

export const CAPACITY_SCHEMA_VERSION = 1;

/** Bounded so one publish transaction (pool + job + 2 rows per contributor) stays under 100 actions. */
export const MAX_ACTIVE_CONTRIBUTORS_PER_POOL = 40;

/** Bucket writes per TransactWriteItems call, plus one pool fence ConditionCheck. */
export const BUCKET_WRITE_BATCH = 25;
