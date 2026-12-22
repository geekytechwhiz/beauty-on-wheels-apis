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
