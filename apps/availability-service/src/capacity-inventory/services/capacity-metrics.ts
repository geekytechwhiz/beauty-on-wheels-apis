import { MetricUnit, Metrics } from '@aws-lambda-powertools/metrics';
import { getConfig } from '@api-hub/observability';

/**
 * Capacity inventory metrics. Pool, commitment, vendor and crew ids are never
 * used as dimensions (unbounded cardinality); they belong in structured logs.
 */
export const CAPACITY_METRIC = {
  EVENT_RECEIVED: 'CapacityCommitmentEventReceived',
  EVENT_DUPLICATE: 'CapacityCommitmentEventDuplicate',
  EVENT_STALE: 'CapacityCommitmentEventStale',
  EVENT_INVALID: 'CapacityCommitmentEventInvalid',
  SUPPLY_INTEGRITY_CONFLICT: 'CapacitySupplyIntegrityConflict',
  GENERATION_STARTED: 'CapacityGenerationStarted',
  GENERATION_COMPLETED: 'CapacityGenerationCompleted',
  GENERATION_FAILED: 'CapacityGenerationFailed',
  GENERATION_DURATION: 'CapacityGenerationDuration',
  GENERATION_STUCK: 'CapacityGenerationStuck',
  GENERATION_SUPERSEDED: 'CapacityGenerationSuperseded',
  VERSION_LAG: 'CapacityInventoryVersionLag',
  HORIZON_GAP: 'CapacityInventoryHorizonGap',
  DRIFT: 'CapacityInventoryDrift',
  CONFLICT: 'CapacityInventoryConflict',
  OVERCOMMITTED_BUCKETS: 'OvercommittedCapacityBuckets',
  DEFICIT_MINUTES: 'CapacityInventoryDeficitMinutes',
  SHADOW_SALES_ATTEMPT: 'CapacityShadowInventorySalesAttempt',
  VENDOR_SUPPLY_FAILURE: 'CapacityVendorSupplyFailure',
  CATALOG_REQUIREMENTS_FAILURE: 'CapacityCatalogRequirementsFailure',
  ALLOCATION_PLANNED: 'CapacityAllocationPlanned',
  ALLOCATION_REJECTED: 'CapacityAllocationRejected',
  ALLOCATION_PLANNING_DURATION: 'CapacityAllocationPlanningDuration',
  HOLD_STARTED: 'CapacityHoldStarted',
  HOLD_SUCCEEDED: 'CapacityHoldSucceeded',
  HOLD_REJECTED: 'CapacityHoldRejected',
  HOLD_DURATION: 'CapacityHoldDuration',
  HOLD_CONTENTION: 'CapacityHoldContention',
  CONFIRM_SUCCEEDED: 'CapacityConfirmSucceeded',
  CONFIRM_REJECTED: 'CapacityConfirmRejected',
  RELEASE_SUCCEEDED: 'CapacityReleaseSucceeded',
  HOLD_EXPIRED: 'CapacityHoldExpired',
  EXPIRY_DEFERRED_PAYMENT_UNKNOWN: 'CapacityExpiryDeferredPaymentUnknown',
  COMPENSATION_COMPLETED: 'CapacityCompensationCompleted',
  WORKFLOW_RESUMED: 'CapacityReservationWorkflowResumed',
  RECONCILIATION_REQUIRED: 'CapacityReservationReconciliationRequired',
  BALANCE_DRIFT: 'CapacityReservationBalanceDrift',
  SUPPLY_FENCE_ACQUIRED: 'CapacitySupplyFenceAcquired',
  SUPPLY_FENCE_STUCK: 'CapacitySupplyFenceStuck',
  MIGRATION_COMPLETED: 'CapacityAllocationMigrationCompleted',
  RENEWAL_CYCLE_CONFIRMED: 'CapacityRenewalCycleConfirmed',
  RENEWAL_CYCLES_RELEASED: 'CapacityRenewalCyclesReleased',
  RENEWAL_CYCLE_EXTENDED: 'CapacityRenewalCycleExtended',
  RENEWAL_EXTENSION_BLOCKED: 'CapacityRenewalExtensionBlocked',
  PLAN_CAPACITY_RELEASED: 'CapacityPlanReleased',
  SCHEDULE_REVISED: 'CapacityScheduleRevised',
  PAYMENT_DISPOSITION_UNAVAILABLE: 'CapacityPaymentDispositionUnavailable',
  MIGRATION_REJECTED: 'CapacityAllocationMigrationRejected',
  TRANSFER_COMPLETED: 'CapacityAllocationTransferCompleted',
  TRANSFER_REJECTED: 'CapacityAllocationTransferRejected',
  AVAILABILITY_REQUESTED: 'PackageAvailabilityRequested',
  AVAILABILITY_PROJECTION_HIT: 'PackageAvailabilityProjectionHit',
  AVAILABILITY_PROJECTION_MISS: 'PackageAvailabilityProjectionMiss',
  AVAILABILITY_PROJECTION_STALE: 'PackageAvailabilityProjectionStale',
  AVAILABILITY_ON_DEMAND: 'PackageAvailabilityOnDemandEvaluation',
  AVAILABILITY_BUDGET_EXHAUSTED: 'PackageAvailabilityBudgetExhausted',
  AVAILABILITY_EVALUATION_DURATION: 'PackageAvailabilityEvaluationDuration',
  AVAILABILITY_EVALUATION_FAILED: 'PackageAvailabilityEvaluationFailed',
  AVAILABILITY_UNKNOWN: 'PackageAvailabilityUnknown',
  AVAILABILITY_PROJECTION_AGE: 'PackageAvailabilityProjectionAge',
  AVAILABILITY_INVALIDATED: 'PackageAvailabilityProjectionInvalidated',
  AVAILABILITY_INVALIDATION_SKIPPED: 'PackageAvailabilityInvalidationSkipped',
  AVAILABILITY_RECOMPUTED: 'PackageAvailabilityProjectionRecomputed',
  AVAILABILITY_STALE_WORKER_DROPPED: 'PackageAvailabilityStaleWorkerDropped',
  AVAILABILITY_WORK_BACKLOG: 'PackageAvailabilityWorkBacklog',
  AVAILABILITY_WORK_ABANDONED: 'PackageAvailabilityWorkAbandoned',
  AVAILABILITY_DRIFT: 'PackageAvailabilityProjectionDrift',
  AVAILABILITY_CHECKOUT_MISMATCH: 'PackageAvailabilityCheckoutMismatch',
  /** Checkout rejection after a fresh advertised result whose inventory changed in between (expected race). */
  AVAILABILITY_CHECKOUT_INVENTORY_CHANGED: 'PackageAvailabilityCheckoutInventoryChanged',
  /** Checkout rejection after an advertised result that was already stale when served. */
  AVAILABILITY_CHECKOUT_STALE_PROJECTION: 'PackageAvailabilityCheckoutStaleProjection',
  /** Checkout rejection for a configuration reason, e.g. Catalog changed the package. */
  AVAILABILITY_CHECKOUT_CONFIGURATION_CHANGED: 'PackageAvailabilityCheckoutConfigurationChanged',
  AVAILABILITY_STREAM_LAG: 'PackageAvailabilityStreamLag',
  AVAILABILITY_FANOUT_DEFERRED: 'PackageAvailabilityFanOutDeferred',
  AVAILABILITY_FANOUT_COMPLETED: 'PackageAvailabilityFanOutCompleted',
  AVAILABILITY_POOL_UNRESOLVED: 'PackageAvailabilityPoolUnresolved',
  AVAILABILITY_TIMEZONE_MISMATCH: 'PackageAvailabilityTimezoneMismatch',
  AVAILABILITY_RECONCILE_CHECKED: 'PackageAvailabilityReconcileChecked',
  AVAILABILITY_ROUTING_REJECTED: 'CapacityEngineRoutingRejected',
  ACTIVATION_TRANSITIONED: 'CapacityActivationTransitioned',
  FRESH_INIT_VERIFIED: 'CapacityFreshInitVerified',
  FRESH_INIT_REJECTED: 'CapacityFreshInitRejected',
 
  LEGACY_RESERVATION_REFUSED: 'CapacityLegacyReservationRefused',
  ACTIVATION_GATES_FAILED: 'CapacityActivationGatesFailed',
  /** Every pause of an authoritative scope; any occurrence pages. */
  ACTIVATION_SALES_PAUSED: 'CapacityActivationSalesPaused',
  LEGACY_MIGRATION_APPLIED: 'CapacityLegacyMigrationApplied',
  LEGACY_MIGRATION_EXCEPTION: 'CapacityLegacyMigrationException',
  LEGACY_MIGRATION_DEFICIT_MINUTES: 'CapacityLegacyMigrationDeficitMinutes',
  LEGACY_MIGRATION_LEASE_LOST: 'CapacityLegacyMigrationLeaseLost',
  LEGACY_MIGRATION_RECONCILIATION_REQUIRED: 'CapacityLegacyMigrationReconciliationRequired',
} as const;
export type CapacityMetricName = (typeof CAPACITY_METRIC)[keyof typeof CAPACITY_METRIC];

export type CapacityMetricUnit = 'Count' | 'Milliseconds';

export interface CapacityMetricSink {
  record(name: CapacityMetricName, value: number, unit: CapacityMetricUnit): void;
}

class PowertoolsSink implements CapacityMetricSink {
  record(name: CapacityMetricName, value: number, unit: CapacityMetricUnit): void {
    try {
      const config = getConfig();
      const metrics = new Metrics({
        namespace: config.metricsNamespace,
        serviceName: config.serviceName || 'availability-service',
      });
      metrics.addMetric(name, unit === 'Milliseconds' ? MetricUnit.Milliseconds : MetricUnit.Count, value);
      metrics.publishStoredMetrics();
    } catch {
      // Metrics never fail inventory processing.
    }
  }
}

const silentSink: CapacityMetricSink = { record: () => undefined };

let sink: CapacityMetricSink =
  process.env.JEST_WORKER_ID !== undefined || process.env.NODE_ENV === 'test' ? silentSink : new PowertoolsSink();

export function setCapacityMetricSink(next: CapacityMetricSink | undefined): void {
  sink = next ?? silentSink;
}

export function recordCapacityMetric(name: CapacityMetricName, value = 1, unit: CapacityMetricUnit = 'Count'): void {
  sink.record(name, value, unit);
}
