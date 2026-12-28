import { civilDateInTimezone } from '@api-hub/event-platform';
import { BaseError, NotFoundError, ValidationError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { addDays, daysBetweenInclusive, eachDate, eachMonth, isCivilDateString } from '../domain/calendar';
import type { CapacityBucket } from '../domain/capacity-bucket';
import {
  CAPACITY_READINESS_REASON,
  addReadinessBucket,
  emptyReadinessTotals,
  evaluatePoolReadiness,
  isUnresolvedConflict,
  overallReadiness,
  type CapacityReadinessReason,
  type CapacityReadinessStatus,
  type PoolReadiness,
} from '../domain/capacity-readiness';
import {
  DATE_CAPACITY_STATE,
  GENERATION_STATUS,
  INVENTORY_MODE,
  POOL_GENERATION_STATUS,
  type DateCapacityState,
  type PoolGenerationStatus,
} from '../domain/constants';
import type { CapacityConflict, CapacityGenerationJob, CapacityPool } from '../domain/records';
import {
  getCapacityInventoryRepository,
  type CapacityInventoryRepository,
  type Page,
} from '../repositories/capacity-inventory.repository';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';

const MAX_POOLS_PER_SCOPE = 50;
const MAX_SCOPE_QUERY_DAYS = 31;
const READINESS_DEFAULT_DAYS = 7;
const READINESS_CONFLICT_SCAN = 50;

export const QUERY_PURPOSE = {
  INSPECTION: 'inspection',
  SALE: 'sale',
} as const;

export class ShadowInventoryNotSellableError extends BaseError {
  constructor() {
    super('Capacity inventory is in shadow mode and cannot be used for sales', 409, 'SHADOW_INVENTORY_NOT_SELLABLE');
    this.name = 'ShadowInventoryNotSellableError';
  }
}

export interface PoolSummary {
  capacityPoolId: string;
  vendorId: string;
  communityId: string;
  timezone: string;
  crewIds: string[];
  inventoryMode: CapacityPool['inventoryMode'];
  /** Never true in Phase 2: shadow inventory is inspection-only. */
  sellable: boolean;
  generationStatus: PoolGenerationStatus;
  /** True when the published revision is the latest requested one. */
  consistent: boolean;
  activeInventoryRevision: number;
  desiredInventoryRevision: number;
  coverageFrom?: string;
  coverageThrough?: string;
  obligationCoverage: CapacityPool['obligationCoverage'];
  lastPublishedAt?: string;
}

export interface CapacityTotals {
  productiveMinutes: number;
  sellableMinutes: number;
  bufferMinutes: number;
  heldMinutes: number;
  soldMinutes: number;
  availableMinutes: number;
  deficitMinutes: number;
}

export interface DateInventory {
  date: string;
  state: DateCapacityState;
  totals: CapacityTotals;
  buckets?: CapacityBucket[];
}

function emptyTotals(): CapacityTotals {
  return {
    productiveMinutes: 0,
    sellableMinutes: 0,
    bufferMinutes: 0,
    heldMinutes: 0,
    soldMinutes: 0,
    availableMinutes: 0,
    deficitMinutes: 0,
  };
}

function addTotals(totals: CapacityTotals, bucket: CapacityBucket): void {
  totals.productiveMinutes += bucket.productiveMinutes;
  totals.sellableMinutes += bucket.sellableMinutes;
  totals.bufferMinutes += bucket.bufferMinutes;
  totals.heldMinutes += bucket.heldMinutes;
  totals.soldMinutes += bucket.soldMinutes;
  totals.availableMinutes += bucket.availableMinutes;
  totals.deficitMinutes += bucket.deficitMinutes;
}

export function poolGenerationStatus(pool: CapacityPool): PoolGenerationStatus {
  if (pool.generationStatus === GENERATION_STATUS.FAILED_PERMANENT) return POOL_GENERATION_STATUS.FAILED;
  if (pool.activeInventoryRevision === 0 && pool.desiredInventoryRevision === 0) {
    return POOL_GENERATION_STATUS.NOT_GENERATED;
  }
  return pool.activeInventoryRevision === pool.desiredInventoryRevision
    ? POOL_GENERATION_STATUS.READY
    : POOL_GENERATION_STATUS.GENERATING;
}

export function summarizePool(pool: CapacityPool): PoolSummary {
  return {
    capacityPoolId: pool.capacityPoolId,
    vendorId: pool.vendorId,
    communityId: pool.communityId,
    timezone: pool.timezone,
    crewIds: pool.crewIds,
    inventoryMode: pool.inventoryMode,
    sellable: false,
    generationStatus: poolGenerationStatus(pool),
    consistent: pool.activeInventoryRevision > 0 && pool.activeInventoryRevision === pool.desiredInventoryRevision,
    activeInventoryRevision: pool.activeInventoryRevision,
    desiredInventoryRevision: pool.desiredInventoryRevision,
    ...(pool.coverageFrom ? { coverageFrom: pool.coverageFrom } : {}),
    ...(pool.coverageThrough ? { coverageThrough: pool.coverageThrough } : {}),
    obligationCoverage: pool.obligationCoverage,
    ...(pool.lastPublishedAt ? { lastPublishedAt: pool.lastPublishedAt } : {}),
  };
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`${field} is required`);
  return value.trim();
}

function requireRange(input: { fromDate?: unknown; toDate?: unknown }, maxDays: number): { from: string; to: string } {
  if (!isCivilDateString(input.fromDate) || !isCivilDateString(input.toDate)) {
    throw new ValidationError('fromDate and toDate must be YYYY-MM-DD dates');
  }
  if (input.fromDate > input.toDate) throw new ValidationError('fromDate must not be after toDate');
  if (daysBetweenInclusive(input.fromDate, input.toDate) > maxDays) {
    throw new ValidationError(`Date range must not exceed ${maxDays} days`);
  }
  return { from: input.fromDate, to: input.toDate };
}

function optionalLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
    throw new ValidationError(`limit must be an integer between 1 and ${max}`);
  }
  return value as number;
}

/**
 * Read-only views of crew-minute inventory. Every response carries the pool's
 * readiness: callers must not treat dates as authoritative unless the pool is
 * `ready` and `consistent`, and in Phase 2 nothing is ever `sellable`.
 */
export class CapacityQueryService {
  constructor(
    private readonly repository: CapacityInventoryRepository = getCapacityInventoryRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Rejects sale-time use of inventory that is not authoritative. */
  assertPurpose(pool: CapacityPool, purpose: unknown): void {
    if (purpose === undefined || purpose === QUERY_PURPOSE.INSPECTION) return;
    if (purpose !== QUERY_PURPOSE.SALE) throw new ValidationError('purpose must be inspection or sale');
    if (pool.inventoryMode !== INVENTORY_MODE.AUTHORITATIVE) {
      recordCapacityMetric(CAPACITY_METRIC.SHADOW_SALES_ATTEMPT);
      throw new ShadowInventoryNotSellableError();
    }
  }

  async requirePool(capacityPoolId: string): Promise<CapacityPool> {
    const pool = await this.repository.getPool(capacityPoolId);
    if (!pool) throw new NotFoundError('Capacity pool not found');
    return pool;
  }

  async listCommunityPools(input: { communityId?: unknown; limit?: unknown; cursor?: unknown }): Promise<Page<PoolSummary>> {
    const communityId = requireText(input.communityId, 'communityId');
    const page = await this.repository.listPoolIdsForCommunity(
      communityId,
      optionalLimit(input.limit, 25, MAX_POOLS_PER_SCOPE),
      typeof input.cursor === 'string' ? input.cursor : undefined,
    );
    const pools = await this.repository.batchGetPools(page.items);
    return { items: pools.map(summarizePool), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
  }

  async getPoolInventory(input: {
    capacityPoolId?: unknown;
    fromDate?: unknown;
    toDate?: unknown;
    crewId?: unknown;
    includeRetired?: unknown;
    purpose?: unknown;
  }): Promise<{ pool: PoolSummary; dates: DateInventory[] }> {
    const pool = await this.requirePool(requireText(input.capacityPoolId, 'capacityPoolId'));
    this.assertPurpose(pool, input.purpose);
    const range = requireRange(input, this.config.maxQueryDays);
    const crewId = typeof input.crewId === 'string' && input.crewId.trim() ? input.crewId.trim() : undefined;
    const buckets = (await this.bucketsInRange(pool.capacityPoolId, range.from, range.to)).filter(
      (bucket) => (!crewId || bucket.crewId === crewId) && (input.includeRetired === true || !bucket.retired),
    );
    return { pool: summarizePool(pool), dates: this.byDate(pool, range, buckets, true) };
  }

  async getCommunityInventory(input: {
    communityId?: unknown;
    fromDate?: unknown;
    toDate?: unknown;
    offeringId?: unknown;
    purpose?: unknown;
  }): Promise<{ communityId: string; pools: Array<{ pool: PoolSummary; dates: DateInventory[] }>; truncated: boolean }> {
    const communityId = requireText(input.communityId, 'communityId');
    const range = requireRange(input, MAX_SCOPE_QUERY_DAYS);
    const offeringId = typeof input.offeringId === 'string' && input.offeringId.trim() ? input.offeringId.trim() : undefined;
    const page = await this.repository.listPoolIdsForCommunity(communityId, MAX_POOLS_PER_SCOPE);
    const pools = await this.repository.batchGetPools(page.items);
    const result: Array<{ pool: PoolSummary; dates: DateInventory[] }> = [];
    for (const pool of pools) {
      this.assertPurpose(pool, input.purpose);
      const buckets = (await this.bucketsInRange(pool.capacityPoolId, range.from, range.to)).filter(
        (bucket) => !bucket.retired && (!offeringId || bucket.supportedOfferingIds.includes(offeringId)),
      );
      result.push({ pool: summarizePool(pool), dates: this.byDate(pool, range, buckets, false) });
    }
    return { communityId, pools: result, truncated: Boolean(page.nextCursor) };
  }

  async getVendorUtilization(input: { vendorId?: unknown; fromDate?: unknown; toDate?: unknown }): Promise<{
    vendorId: string;
    totals: CapacityTotals & { utilizationPercent: number | null };
    pools: Array<{ pool: PoolSummary; totals: CapacityTotals; overcommittedBuckets: number }>;
    truncated: boolean;
  }> {
    const vendorId = requireText(input.vendorId, 'vendorId');
    const range = requireRange(input, this.config.maxQueryDays);
    const page = await this.repository.listPoolIdsForVendor(vendorId, MAX_POOLS_PER_SCOPE);
    const pools = await this.repository.batchGetPools(page.items);
    const overall = emptyTotals();
    const rows: Array<{ pool: PoolSummary; totals: CapacityTotals; overcommittedBuckets: number }> = [];
    for (const pool of pools) {
      const totals = emptyTotals();
      let overcommittedBuckets = 0;
      for (const bucket of await this.bucketsInRange(pool.capacityPoolId, range.from, range.to)) {
        addTotals(totals, bucket);
        addTotals(overall, bucket);
        if (bucket.deficitMinutes > 0) overcommittedBuckets += 1;
      }
      rows.push({ pool: summarizePool(pool), totals, overcommittedBuckets });
    }
    const demand = overall.heldMinutes + overall.soldMinutes;
    return {
      vendorId,
      totals: {
        ...overall,
        utilizationPercent: overall.sellableMinutes > 0 ? Math.round((demand / overall.sellableMinutes) * 10_000) / 100 : null,
      },
      pools: rows,
      truncated: Boolean(page.nextCursor),
    };
  }

  /**
   * Phase 8.4 G-06: per-pool readiness of a vendor's commitment inventory over a range
   * (default: the next 7 days in each pool's time zone). Advisory and read-only.
   */
  async getVendorReadiness(input: { vendorId?: unknown; fromDate?: unknown; toDate?: unknown; communityId?: unknown }): Promise<{
    vendorId: string;
    status: CapacityReadinessStatus;
    reasonCodes: CapacityReadinessReason[];
    pools: Array<PoolSummary & { range: { fromDate: string; toDate: string }; readiness: PoolReadiness }>;
    truncated: boolean;
  }> {
    const vendorId = requireText(input.vendorId, 'vendorId');
    const communityId = typeof input.communityId === 'string' && input.communityId.trim() ? input.communityId.trim() : undefined;
    if ((input.fromDate === undefined) !== (input.toDate === undefined)) {
      throw new ValidationError('fromDate and toDate must be supplied together');
    }
    const explicit = input.fromDate === undefined ? undefined : requireRange(input, MAX_SCOPE_QUERY_DAYS);
    const page = await this.repository.listPoolIdsForVendor(vendorId, MAX_POOLS_PER_SCOPE);
    const pools = (await this.repository.batchGetPools(page.items))
      .filter((pool) => pool.vendorId === vendorId && (!communityId || pool.communityId === communityId))
      .sort((left, right) => left.capacityPoolId.localeCompare(right.capacityPoolId));
    const rows = [];
    for (const pool of pools) {
      const fromDate = explicit?.from ?? civilDateInTimezone(this.now(), pool.timezone);
      const toDate = explicit?.to ?? addDays(fromDate, READINESS_DEFAULT_DAYS - 1);
      const totals = emptyReadinessTotals();
      for (const bucket of await this.bucketsInRange(pool.capacityPoolId, fromDate, toDate)) addReadinessBucket(totals, bucket);
      const conflicts = await this.repository.listPoolConflicts(pool.capacityPoolId, READINESS_CONFLICT_SCAN);
      const readiness = evaluatePoolReadiness({
        pool,
        generationStatus: poolGenerationStatus(pool),
        range: { fromDate, toDate },
        totals,
        openConflicts: {
          count: conflicts.items.filter(isUnresolvedConflict).length,
          truncated: Boolean(conflicts.nextCursor),
        },
      });
      rows.push({ ...summarizePool(pool), range: { fromDate, toDate }, readiness });
    }
    const reasonCodes = rows.length === 0
      ? [CAPACITY_READINESS_REASON.NO_POOLS]
      : [...new Set(rows.flatMap((row) => row.readiness.reasonCodes))];
    return {
      vendorId,
      status: overallReadiness(rows.map((row) => row.readiness.status)),
      reasonCodes,
      pools: rows,
      truncated: Boolean(page.nextCursor),
    };
  }

  async getGenerationStatus(input: { capacityPoolId?: unknown }): Promise<{
    pool: PoolSummary;
    jobs: CapacityGenerationJob[];
    completedMonths: string[];
  }> {
    const pool = await this.requirePool(requireText(input.capacityPoolId, 'capacityPoolId'));
    const jobs = await this.repository.listRecentJobs(pool.capacityPoolId, 5);
    const chunks =
      pool.desiredInventoryRevision > 0
        ? await this.repository.listChunks(pool.capacityPoolId, pool.desiredInventoryRevision)
        : [];
    return {
      pool: summarizePool(pool),
      jobs: jobs.map((job) => {
        const visible = { ...job };
        delete visible.leaseToken;
        return visible;
      }),
      completedMonths: chunks.map((chunk) => chunk.month).sort(),
    };
  }

  async getConflicts(input: { capacityPoolId?: unknown; limit?: unknown; cursor?: unknown }): Promise<Page<CapacityConflict>> {
    const limit = optionalLimit(input.limit, 50, 200);
    const cursor = typeof input.cursor === 'string' ? input.cursor : undefined;
    if (input.capacityPoolId !== undefined) {
      return this.repository.listPoolConflicts(requireText(input.capacityPoolId, 'capacityPoolId'), limit, cursor);
    }
    return this.repository.listOpenConflicts(limit, cursor);
  }

  async bucketsInRange(capacityPoolId: string, from: string, to: string): Promise<CapacityBucket[]> {
    const buckets: CapacityBucket[] = [];
    for (const month of eachMonth(from, to)) {
      const monthFrom = from > `${month}-01` ? from : `${month}-01`;
      const monthTo = to < `${month}-31` ? to : `${month}-31`;
      buckets.push(...(await this.repository.listBuckets(capacityPoolId, month, monthFrom, monthTo)));
    }
    return buckets;
  }

  private byDate(
    pool: CapacityPool,
    range: { from: string; to: string },
    buckets: CapacityBucket[],
    includeBuckets: boolean,
  ): DateInventory[] {
    const grouped = new Map<string, CapacityBucket[]>();
    for (const bucket of buckets) grouped.set(bucket.date, [...(grouped.get(bucket.date) ?? []), bucket]);
    return eachDate(range.from, range.to).map((date) => {
      const dateBuckets = grouped.get(date) ?? [];
      const totals = emptyTotals();
      for (const bucket of dateBuckets) addTotals(totals, bucket);
      // Past dates keep the buckets written while they were inside the horizon.
      const covered =
        pool.activeInventoryRevision > 0 &&
        pool.coverageFrom !== undefined &&
        pool.coverageThrough !== undefined &&
        date <= pool.coverageThrough &&
        (date >= pool.coverageFrom || dateBuckets.length > 0);
      const state: DateCapacityState = !covered
        ? DATE_CAPACITY_STATE.NOT_GENERATED
        : totals.productiveMinutes > 0
          ? DATE_CAPACITY_STATE.SUPPLIED
          : DATE_CAPACITY_STATE.ZERO_SUPPLY;
      return { date, state, totals, ...(includeBuckets ? { buckets: dateBuckets } : {}) };
    });
  }
}

let service: CapacityQueryService | undefined;

export function getCapacityQueryService(): CapacityQueryService {
  service ??= new CapacityQueryService();
  return service;
}
