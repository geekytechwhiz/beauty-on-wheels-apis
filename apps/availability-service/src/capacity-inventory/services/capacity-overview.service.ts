import { OPEN_ENDED_SUPPLY_DATE, civilDateInTimezone } from '@api-hub/event-platform';
import { NotFoundError, ValidationError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { addDays, daysBetweenInclusive, eachDate, eachMonth, isCivilDateString } from '../domain/calendar';
import type { CapacityBucket } from '../domain/capacity-bucket';
import { isUnresolvedConflict } from '../domain/capacity-readiness';
import {
  BUCKET_STATUS,
  CONFLICT_KIND,
  DATE_CAPACITY_STATE,
  type BlockReason,
  type BucketStatus,
  type DateCapacityState,
} from '../domain/constants';
import type { CapacityConflict, CapacityPool, CommercialUsage } from '../domain/records';
import {
  getCapacityInventoryRepository,
  type CapacityInventoryRepository,
} from '../repositories/capacity-inventory.repository';
import { summarizePool, type PoolSummary } from './capacity-query.service';

const MAX_POOLS = 50;
const MAX_COMMUNITY_DAYS = 31;
const DEFAULT_DAYS = 14;
const CONFLICTS_PER_POOL = 100;

/** Minutes of members' working time. A minute is counted once, however many packages share it. */
export interface CapacityMinutes {
  productiveMinutes: number;
  bufferMinutes: number;
  sellableMinutes: number;
  heldMinutes: number;
  soldMinutes: number;
  /** Part of soldMinutes kept for unpaid future cycles. */
  renewalReservedMinutes: number;
  availableMinutes: number;
  /** Not sellable although planned: sales stopped, conflicts or migration. */
  blockedMinutes: number;
  deficitMinutes: number;
}

export type CapacityFigures = CapacityMinutes & { utilizationPercent: number | null };

export interface CapacityDay extends CapacityFigures {
  date: string;
  state: DateCapacityState;
  /** Team members with planned time on this day. */
  workers: number;
}

export interface CapacityOverview {
  vendorId?: string;
  communityId?: string;
  fromDate: string;
  toDate: string;
  totals: CapacityFigures;
  dates: CapacityDay[];
  pools: Array<PoolSummary & {
    workforceBased: boolean;
    teamIds: string[];
    totals: CapacityFigures;
    openShortages: number;
    openConflicts: number;
    commitments: Array<{
      commitmentId: string;
      status: string;
      salesBlocked: boolean;
      offeringIds: string[];
      effectiveFrom: string;
      effectiveTo: string | null;
      /** Commercial ceiling per day; null = limited by the workforce only. */
      maxVisitsPerDay: number | null;
      /** Visits counted against the ceiling in the range. */
      usedVisits: number;
    }>;
  }>;
  truncated: boolean;
}

export interface PoolCalendarDay extends CapacityDay {
  slots: Array<{
    teamId: string;
    /** Staff member; absent for a crew that works as one unit. */
    workerId?: string;
    startTime: string;
    endTime: string;
    sellableMinutes: number;
    heldMinutes: number;
    soldMinutes: number;
    availableMinutes: number;
    deficitMinutes: number;
    status: BucketStatus;
    blockReasons: BlockReason[];
    commitmentIds: string[];
  }>;
}

export interface CapacityIssue extends CapacityConflict {
  vendorId: string;
  communityId: string;
}

function noMinutes(): CapacityMinutes {
  return {
    productiveMinutes: 0,
    bufferMinutes: 0,
    sellableMinutes: 0,
    heldMinutes: 0,
    soldMinutes: 0,
    renewalReservedMinutes: 0,
    availableMinutes: 0,
    blockedMinutes: 0,
    deficitMinutes: 0,
  };
}

function add(total: CapacityMinutes, bucket: CapacityBucket): void {
  total.productiveMinutes += bucket.productiveMinutes;
  total.bufferMinutes += bucket.bufferMinutes;
  total.sellableMinutes += bucket.sellableMinutes;
  total.heldMinutes += bucket.heldMinutes;
  total.soldMinutes += bucket.soldMinutes;
  total.renewalReservedMinutes += bucket.renewalReservedMinutes ?? 0;
  total.availableMinutes += bucket.availableMinutes;
  if (bucket.status !== BUCKET_STATUS.ACTIVE && bucket.status !== BUCKET_STATUS.OVERCOMMITTED) {
    total.blockedMinutes += Math.max(0, bucket.sellableMinutes - bucket.heldMinutes - bucket.soldMinutes);
  }
  total.deficitMinutes += bucket.deficitMinutes;
}

function figures(total: CapacityMinutes): CapacityFigures {
  return {
    ...total,
    utilizationPercent: total.sellableMinutes > 0
      ? Math.round(((total.heldMinutes + total.soldMinutes) / total.sellableMinutes) * 1_000) / 10
      : null,
  };
}

/** Withdrawn supply counts only while visits still depend on it. */
function relevant(bucket: CapacityBucket): boolean {
  return !bucket.retired || bucket.heldMinutes + bucket.soldMinutes > 0;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Operational capacity views for administrators and, limited to one vendor, for partners.
 * Everything is derived from stored inventory; clients only display it.
 */
export class CapacityOverviewService {
  constructor(
    private readonly repository: CapacityInventoryRepository = getCapacityInventoryRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async getOverview(input: {
    vendorId?: unknown;
    communityId?: unknown;
    fromDate?: unknown;
    toDate?: unknown;
  }): Promise<CapacityOverview> {
    const vendorId = text(input.vendorId);
    const communityId = text(input.communityId);
    if (!vendorId && !communityId) throw new ValidationError('vendorId or communityId is required');
    const range = this.range(input, vendorId ? this.config.maxQueryDays : MAX_COMMUNITY_DAYS);
    const { pools, truncated } = await this.pools(vendorId, communityId);
    const loaded = await Promise.all(pools.map((pool) => this.loadPool(pool, range)));
    const total = noMinutes();
    const all = loaded.flatMap((item) => item.buckets);
    all.forEach((bucket) => add(total, bucket));
    return {
      ...(vendorId ? { vendorId } : {}),
      ...(communityId ? { communityId } : {}),
      fromDate: range.from,
      toDate: range.to,
      totals: figures(total),
      dates: eachDate(range.from, range.to).map((date) => day(date, pools, all.filter((bucket) => bucket.date === date))),
      pools: loaded.map(({ view }) => view),
      truncated,
    };
  }

  /** Who works when in one community, with the load of every member. */
  async getCalendar(input: { capacityPoolId?: unknown; fromDate?: unknown; toDate?: unknown }): Promise<{
    pool: PoolSummary;
    dates: PoolCalendarDay[];
  }> {
    const pool = await this.requirePool(input.capacityPoolId);
    const range = this.range(input, MAX_COMMUNITY_DAYS);
    const buckets = await this.buckets(pool.capacityPoolId, range);
    return {
      pool: summarizePool(pool),
      dates: eachDate(range.from, range.to).map((date) => {
        const today = buckets.filter((bucket) => bucket.date === date);
        return {
          ...day(date, [pool], today),
          slots: today
            .map((bucket) => ({
              teamId: bucket.crewId,
              ...(bucket.laneId ? { workerId: bucket.laneId } : {}),
              startTime: bucket.localStartTime,
              endTime: bucket.localEndTime,
              sellableMinutes: bucket.sellableMinutes,
              heldMinutes: bucket.heldMinutes,
              soldMinutes: bucket.soldMinutes,
              availableMinutes: bucket.availableMinutes,
              deficitMinutes: bucket.deficitMinutes,
              status: bucket.status,
              blockReasons: bucket.blockReasons,
              commitmentIds: bucket.commitmentIds ?? [bucket.commitmentId],
            }))
            .sort((left, right) => left.startTime.localeCompare(right.startTime) || (left.workerId ?? '').localeCompare(right.workerId ?? '')),
        };
      }),
    };
  }

  /** Unresolved problems: of one vendor or community, or the platform-wide queue. */
  async listIssues(input: { vendorId?: unknown; communityId?: unknown; kind?: unknown; limit?: unknown; cursor?: unknown }): Promise<{
    items: CapacityIssue[];
    nextCursor?: string;
    truncated: boolean;
  }> {
    const vendorId = text(input.vendorId);
    const communityId = text(input.communityId);
    const kind = text(input.kind);
    if (kind && !(Object.values(CONFLICT_KIND) as string[]).includes(kind)) {
      throw new ValidationError(`kind must be one of ${Object.values(CONFLICT_KIND).join(', ')}`);
    }
    const wanted = (conflict: CapacityConflict) => isUnresolvedConflict(conflict) && (!kind || conflict.kind === kind);
    if (vendorId || communityId) {
      const { pools, truncated } = await this.pools(vendorId, communityId);
      const pages = await Promise.all(pools.map(async (pool) => {
        const page = await this.repository.listPoolConflicts(pool.capacityPoolId, CONFLICTS_PER_POOL);
        return { more: Boolean(page.nextCursor), items: page.items.filter(wanted).map((item) => issue(item, pool)) };
      }));
      return {
        items: pages.flatMap((page) => page.items).sort((left, right) => (left.date ?? '').localeCompare(right.date ?? '')),
        truncated: truncated || pages.some((page) => page.more),
      };
    }
    const limit = input.limit === undefined ? 50 : Number(input.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ValidationError('limit must be an integer between 1 and 200');
    const page = await this.repository.listOpenConflicts(limit, text(input.cursor));
    const pools = new Map((await this.repository.batchGetPools([...new Set(page.items.map((item) => item.capacityPoolId))]))
      .map((pool) => [pool.capacityPoolId, pool]));
    return {
      items: page.items.filter(wanted).flatMap((item) => {
        const pool = pools.get(item.capacityPoolId);
        return pool ? [issue(item, pool)] : [];
      }),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      truncated: false,
    };
  }

  private async loadPool(pool: CapacityPool, range: { from: string; to: string }) {
    const [buckets, contributors, conflicts, usage] = await Promise.all([
      this.buckets(pool.capacityPoolId, range),
      this.repository.listContributors(pool.capacityPoolId),
      this.repository.listPoolConflicts(pool.capacityPoolId, CONFLICTS_PER_POOL),
      this.usage(pool, range),
    ]);
    const snapshots = await Promise.all(contributors.map((item) =>
      this.repository.getSnapshot(item.commitmentId, item.appliedVersion || item.desiredVersion)));
    const total = noMinutes();
    buckets.forEach((bucket) => add(total, bucket));
    const open = conflicts.items.filter(isUnresolvedConflict);
    const view: CapacityOverview['pools'][number] = {
      ...summarizePool(pool),
      workforceBased: pool.workforceBased === true,
      teamIds: pool.crewIds,
      totals: figures(total),
      openShortages: open.filter((item) => item.kind === CONFLICT_KIND.CAPACITY_SHORTFALL).length,
      openConflicts: open.length,
      commitments: contributors.map((item, index) => ({
        commitmentId: item.commitmentId,
        status: item.status,
        salesBlocked: item.salesBlocked,
        offeringIds: snapshots[index]?.supply.supportedOfferingIds ?? [],
        effectiveFrom: item.effectiveFrom,
        effectiveTo: item.effectiveTo === OPEN_ENDED_SUPPLY_DATE ? null : item.effectiveTo,
        maxVisitsPerDay: snapshots[index]?.supply.workforce?.maxVisitsPerDay ?? null,
        usedVisits: usage.filter((entry) => entry.commitmentId === item.commitmentId).reduce((sum, entry) => sum + entry.usedVisits, 0),
      })),
    };
    return { view, buckets };
  }

  private async pools(vendorId: string | undefined, communityId: string | undefined) {
    const page = vendorId
      ? await this.repository.listPoolIdsForVendor(vendorId, MAX_POOLS)
      : await this.repository.listPoolIdsForCommunity(communityId!, MAX_POOLS);
    const pools = (await this.repository.batchGetPools(page.items))
      .filter((pool) => (!vendorId || pool.vendorId === vendorId) && (!communityId || pool.communityId === communityId))
      .sort((left, right) => left.capacityPoolId.localeCompare(right.capacityPoolId));
    return { pools, truncated: Boolean(page.nextCursor) };
  }

  private async buckets(capacityPoolId: string, range: { from: string; to: string }): Promise<CapacityBucket[]> {
    const pages = await Promise.all(eachMonth(range.from, range.to).map((month) =>
      this.repository.listBuckets(capacityPoolId, month, range.from, range.to)));
    return pages.flat().filter(relevant);
  }

  private async usage(pool: CapacityPool, range: { from: string; to: string }): Promise<CommercialUsage[]> {
    if (!pool.workforceBased) return [];
    const pages = await Promise.all(eachMonth(range.from, range.to).map((month) =>
      this.repository.listCommercialUsage(pool.capacityPoolId, month, range.from, range.to)));
    return pages.flat();
  }

  private async requirePool(value: unknown): Promise<CapacityPool> {
    const capacityPoolId = text(value);
    if (!capacityPoolId) throw new ValidationError('capacityPoolId is required');
    const pool = await this.repository.getPool(capacityPoolId);
    if (!pool) throw new NotFoundError('Capacity pool not found');
    return pool;
  }

  private range(input: { fromDate?: unknown; toDate?: unknown }, maxDays: number): { from: string; to: string } {
    const from = text(input.fromDate) ?? civilDateInTimezone(this.now(), 'Asia/Kolkata');
    const to = text(input.toDate) ?? addDays(from, DEFAULT_DAYS - 1);
    if (!isCivilDateString(from) || !isCivilDateString(to)) throw new ValidationError('fromDate and toDate must be YYYY-MM-DD dates');
    if (from > to) throw new ValidationError('fromDate must not be after toDate');
    if (daysBetweenInclusive(from, to) > maxDays) throw new ValidationError(`Date range must not exceed ${maxDays} days`);
    return { from, to };
  }
}

function day(date: string, pools: readonly CapacityPool[], buckets: readonly CapacityBucket[]): CapacityDay {
  const total = noMinutes();
  buckets.forEach((bucket) => add(total, bucket));
  const covered = buckets.length > 0 || pools.some((pool) =>
    pool.activeInventoryRevision > 0 && pool.coverageFrom !== undefined && pool.coverageThrough !== undefined
    && date >= pool.coverageFrom && date <= pool.coverageThrough);
  return {
    date,
    state: !covered
      ? DATE_CAPACITY_STATE.NOT_GENERATED
      : total.productiveMinutes > 0 ? DATE_CAPACITY_STATE.SUPPLIED : DATE_CAPACITY_STATE.ZERO_SUPPLY,
    workers: new Set(buckets.filter((bucket) => bucket.productiveMinutes > 0 && !bucket.retired).map((bucket) => bucket.laneId ?? bucket.crewId)).size,
    ...figures(total),
  };
}

function issue(conflict: CapacityConflict, pool: CapacityPool): CapacityIssue {
  return { ...conflict, vendorId: pool.vendorId, communityId: pool.communityId };
}

let service: CapacityOverviewService | undefined;

export function getCapacityOverviewService(): CapacityOverviewService {
  service ??= new CapacityOverviewService();
  return service;
}
