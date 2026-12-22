import { INVENTORY_MODE, type InventoryMode } from './domain/constants';
import { parseBlockBoundaries } from './domain/capacity-plan';
import { RESERVATION_EXECUTION_MODE, type ReservationExecutionMode } from './domain/reservation-constants';
import { formatClockMinutes } from '@api-hub/event-platform';

export interface CapacityInventoryConfig {
  tableName: string;
  /** Mode recorded on newly created pools; `authoritative` is refused in Phase 2. */
  inventoryMode: InventoryMode;
  horizonMonths: number;
  maxFutureStartDays: number;
  blockBoundaries: string[];
  generationLeaseSeconds: number;
  generationMaxAttempts: number;
  /** Wall-clock budget for one generation slice before it yields to the worker. */
  generationTimeBudgetMs: number;
  generateInline: boolean;
  workerBatchSize: number;
  stuckJobMinutes: number;
  vendorSupplyFunctionName: string;
  vendorSupplyTimeoutMs: number;
  vendorSupplyMaxAttempts: number;
  maxQueryDays: number;
  deploymentStage: string;
  reservationMode: ReservationExecutionMode;
  reservationHoldSeconds: number;
  reservationLeaseSeconds: number;
  reservationWorkflowDeadlineSeconds: number;
  reservationChunkMaxWrites: number;
  supplyFenceSeconds: number;
  catalogRequirementsFunctionName: string;
  catalogRequirementsTimeoutMs: number;
  catalogRequirementsMaxAttempts: number;
  /** Advisory package discovery (Phase 5). Counts never reserve inventory. */
  availabilityEvaluationLimit: number;
  availabilityLimitedThreshold: number;
  availabilityMaxPlannerRuns: number;
  availabilityEvaluationBudgetMs: number;
  availabilityRequestBudgetMs: number;
  availabilityMaxOnDemandEvaluations: number;
  availabilityTargetFreshnessSeconds: number;
  availabilityMaxAgeSeconds: number;
  availabilityLeaseSeconds: number;
  availabilityDebounceSeconds: number;
  availabilityWorkerBatchSize: number;
  availabilityMaxAttempts: number;
  availabilityRetentionDays: number;
  /** Stages where a scope may become authoritative (Phase 6). Empty = nowhere. */
  activationAllowedStages: string[];
  /** Stages where a legacy obligation migration may apply writes. Empty = dry-run only. */
  migrationApplyStages: string[];
}

function integer(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid capacity inventory configuration value "${raw}" (expected ${min}..${max})`);
  }
  return value;
}

/**
 * Phase 2 runs inventory in shadow mode only. `authoritative` would make crew-minute
 * buckets the sales authority before reservation, migration and authorization
 * gates exist, so it fails loudly instead of activating.
 */
export function parseInventoryMode(raw: string | undefined): InventoryMode {
  const value = (raw ?? '').trim() || INVENTORY_MODE.SHADOW;
  if (value === INVENTORY_MODE.LEGACY || value === INVENTORY_MODE.SHADOW) return value;
  if (value === INVENTORY_MODE.AUTHORITATIVE) {
    throw new Error('CAPACITY_INVENTORY_MODE=authoritative is not permitted until Phase 3 activation gates pass');
  }
  throw new Error(`Unknown CAPACITY_INVENTORY_MODE "${value}"`);
}

/**
 * Stages on which the shadow reservation engine may execute. Fail-closed: an
 * unknown or production-like stage refuses `nonProduction` mode at startup, so
 * no environment flag alone can run reservations against production data.
 */
export const NON_PRODUCTION_RESERVATION_STAGES: readonly string[] = ['dev', 'local', 'test', 'qa', 'sandbox'];

export function parseReservationMode(raw: string | undefined, stage: string): ReservationExecutionMode {
  const value = (raw ?? '').trim() || RESERVATION_EXECUTION_MODE.DISABLED;
  if (value === RESERVATION_EXECUTION_MODE.DISABLED) return value;
  if (value === RESERVATION_EXECUTION_MODE.NON_PRODUCTION) {
    if (!NON_PRODUCTION_RESERVATION_STAGES.includes(stage) || /prod/i.test(stage)) {
      throw new Error(`CAPACITY_RESERVATION_MODE=nonProduction is not permitted on stage "${stage || '(unset)'}"`);
    }
    return value;
  }
  // `scoped` sells only on pools whose activation scope passed every gate; the flag alone opens nothing.
  if (value === RESERVATION_EXECUTION_MODE.SCOPED) return value;
  throw new Error(`Unknown CAPACITY_RESERVATION_MODE "${value}"`);
}

function stageList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((stage) => stage.trim())
    .filter(Boolean);
}

export function loadCapacityInventoryConfig(source: NodeJS.ProcessEnv = process.env): CapacityInventoryConfig {
  const deploymentStage = (source.CAPACITY_DEPLOYMENT_STAGE ?? '').trim();
  return {
    tableName: source.DYNAMODB_TABLE_NAME ?? '',
    inventoryMode: parseInventoryMode(source.CAPACITY_INVENTORY_MODE),
    horizonMonths: integer(source.CAPACITY_HORIZON_MONTHS, 6, 1, 12),
    maxFutureStartDays: integer(source.CAPACITY_MAX_FUTURE_START_DAYS, 7, 0, 92),
    blockBoundaries: parseBlockBoundaries(source.CAPACITY_BLOCK_SEGMENT_BOUNDARIES).map(formatClockMinutes),
    generationLeaseSeconds: integer(source.CAPACITY_GENERATION_LEASE_SECONDS, 120, 10, 900),
    generationMaxAttempts: integer(source.CAPACITY_GENERATION_MAX_ATTEMPTS, 8, 1, 50),
    generationTimeBudgetMs: integer(source.CAPACITY_GENERATION_TIME_BUDGET_MS, 45_000, 1_000, 840_000),
    generateInline: (source.CAPACITY_GENERATE_INLINE ?? 'true') !== 'false',
    workerBatchSize: integer(source.CAPACITY_WORKER_BATCH_SIZE, 10, 1, 100),
    stuckJobMinutes: integer(source.CAPACITY_STUCK_JOB_MINUTES, 30, 5, 1440),
    vendorSupplyFunctionName: source.VENDOR_CAPACITY_SUPPLY_FUNCTION ?? '',
    vendorSupplyTimeoutMs: integer(source.VENDOR_CAPACITY_SUPPLY_TIMEOUT_MS, 5_000, 100, 30_000),
    vendorSupplyMaxAttempts: integer(source.VENDOR_CAPACITY_SUPPLY_MAX_ATTEMPTS, 3, 1, 5),
    maxQueryDays: integer(source.CAPACITY_MAX_QUERY_DAYS, 93, 1, 200),
    deploymentStage,
    reservationMode: parseReservationMode(source.CAPACITY_RESERVATION_MODE, deploymentStage),
    reservationHoldSeconds: integer(source.CAPACITY_RESERVATION_HOLD_SECONDS, 900, 60, 3_600),
    reservationLeaseSeconds: integer(source.CAPACITY_RESERVATION_LEASE_SECONDS, 60, 10, 600),
    reservationWorkflowDeadlineSeconds: integer(source.CAPACITY_RESERVATION_WORKFLOW_DEADLINE_SECONDS, 600, 60, 3_600),
    reservationChunkMaxWrites: integer(source.CAPACITY_RESERVATION_CHUNK_MAX_WRITES, 90, 4, 90),
    supplyFenceSeconds: integer(source.CAPACITY_SUPPLY_FENCE_SECONDS, 300, 30, 3_600),
    catalogRequirementsFunctionName: source.CATALOG_ALLOCATION_REQUIREMENTS_FUNCTION ?? '',
    catalogRequirementsTimeoutMs: integer(source.CATALOG_ALLOCATION_REQUIREMENTS_TIMEOUT_MS, 5_000, 100, 30_000),
    catalogRequirementsMaxAttempts: integer(source.CATALOG_ALLOCATION_REQUIREMENTS_MAX_ATTEMPTS, 3, 1, 5),
    availabilityEvaluationLimit: integer(source.AVAILABILITY_EVALUATION_LIMIT, 20, 1, 100),
    availabilityLimitedThreshold: integer(source.AVAILABILITY_LIMITED_THRESHOLD, 0, 0, 100),
    availabilityMaxPlannerRuns: integer(source.AVAILABILITY_MAX_PLANNER_RUNS, 120, 1, 2_000),
    availabilityEvaluationBudgetMs: integer(source.AVAILABILITY_EVALUATION_BUDGET_MS, 1_500, 50, 60_000),
    availabilityRequestBudgetMs: integer(source.AVAILABILITY_REQUEST_BUDGET_MS, 2_500, 100, 25_000),
    availabilityMaxOnDemandEvaluations: integer(source.AVAILABILITY_MAX_ON_DEMAND_EVALUATIONS, 3, 0, 25),
    availabilityTargetFreshnessSeconds: integer(source.AVAILABILITY_TARGET_FRESHNESS_SECONDS, 60, 5, 600),
    availabilityMaxAgeSeconds: integer(source.AVAILABILITY_MAX_AGE_SECONDS, 120, 10, 3_600),
    availabilityLeaseSeconds: integer(source.AVAILABILITY_LEASE_SECONDS, 60, 10, 900),
    availabilityDebounceSeconds: integer(source.AVAILABILITY_DEBOUNCE_SECONDS, 5, 0, 300),
    availabilityWorkerBatchSize: integer(source.AVAILABILITY_WORKER_BATCH_SIZE, 25, 1, 200),
    availabilityMaxAttempts: integer(source.AVAILABILITY_MAX_ATTEMPTS, 8, 1, 50),
    availabilityRetentionDays: integer(source.AVAILABILITY_RETENTION_DAYS, 14, 1, 90),
    activationAllowedStages: stageList(source.CAPACITY_ACTIVATION_ALLOWED_STAGES),
    migrationApplyStages: stageList(source.CAPACITY_MIGRATION_APPLY_STAGES),
  };
}

let cached: CapacityInventoryConfig | undefined;

export function capacityInventoryConfig(): CapacityInventoryConfig {
  cached ??= loadCapacityInventoryConfig();
  return cached;
}

export function resetCapacityInventoryConfigForTests(): void {
  cached = undefined;
}
