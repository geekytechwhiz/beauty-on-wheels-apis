import { INVENTORY_MODE, type InventoryMode } from './domain/constants';
import { parseBlockBoundaries } from './domain/capacity-plan';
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

export function loadCapacityInventoryConfig(source: NodeJS.ProcessEnv = process.env): CapacityInventoryConfig {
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
