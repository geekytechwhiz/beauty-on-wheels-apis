import { civilDateInTimezone } from '@api-hub/event-platform';

import type { CapacityInventoryConfig } from '../config';
import { addDays, eachMonth } from '../domain/calendar';
import { INVENTORY_MODE } from '../domain/constants';
import { commercialUsageKey } from '../domain/allocation-planner';
import { bucketCommitmentIds, type CapacityBucket } from '../domain/capacity-bucket';
import type { CapacityPool } from '../domain/records';
import { planRecurrence, type RecurrencePlan } from '../domain/recurrence';
import { MAX_CANDIDATE_POOLS, MAX_MANIFEST_OCCURRENCES } from '../domain/reservation-constants';
import { CAPACITY_ERROR, capacityError, type CapacityErrorCode } from '../domain/reservation-errors';
import type { CatalogAllocationRequirements } from '../integrations/catalog-requirements.client';
import type { CapacityInventoryRepository } from '../repositories/capacity-inventory.repository';

/**
 * Pool selection and inventory loading shared by checkout (`prepare`) and advisory
 * package discovery, so both judge feasibility against the same pools and buckets.
 */

const MAX_COMMUNITY_POOLS = 200;
const POOL_PAGE_SIZE = 50;

export type CandidateRepository = Pick<CapacityInventoryRepository, 'listPoolIdsForCommunity' | 'batchGetPools' | 'listBuckets' | 'listCommercialUsage'>;

export interface PoolCandidateFailure {
  capacityPoolId: string;
  code: CapacityErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export function salesVendorScope(requirements: Pick<CatalogAllocationRequirements, 'sales'>): Set<string> {
  return new Set([...requirements.sales.fulfilmentVendorIds, ...(requirements.sales.vendorId ? [requirements.sales.vendorId] : [])]);
}

/** Community pools of the package's fulfilment vendors that may sell right now (shadow, published, unfenced). */
export async function selectCandidatePools(
  repository: CandidateRepository,
  requirements: CatalogAllocationRequirements,
  nowIso: string,
): Promise<{ pools: CapacityPool[]; failures: PoolCandidateFailure[] }> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await repository.listPoolIdsForCommunity(requirements.sales.communityId, POOL_PAGE_SIZE, cursor);
    ids.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor && ids.length < MAX_COMMUNITY_POOLS);
  const vendors = salesVendorScope(requirements);
  const failures: PoolCandidateFailure[] = [];
  const pools = (await repository.batchGetPools(ids)).filter((pool) => {
    if (vendors.size > 0 && !vendors.has(pool.vendorId)) return false;
    if (pool.inventoryMode !== INVENTORY_MODE.SHADOW) {
      failures.push({ capacityPoolId: pool.capacityPoolId, code: CAPACITY_ERROR.INVENTORY_NOT_READY, message: 'Pool is not a shadow inventory pool' });
      return false;
    }
    if (pool.activeInventoryRevision === 0) {
      failures.push({ capacityPoolId: pool.capacityPoolId, code: CAPACITY_ERROR.INVENTORY_NOT_READY, message: 'Pool has no published inventory' });
      return false;
    }
    if (pool.activeInventoryRevision !== pool.desiredInventoryRevision) {
      failures.push({
        capacityPoolId: pool.capacityPoolId,
        code: CAPACITY_ERROR.INVENTORY_GENERATION_IN_PROGRESS,
        message: 'Pool inventory is being regenerated',
      });
      return false;
    }
    if (pool.supplyFenceId && pool.supplyFenceExpiresAt && pool.supplyFenceExpiresAt >= nowIso) {
      failures.push({ capacityPoolId: pool.capacityPoolId, code: CAPACITY_ERROR.SUPPLY_CHANGE_IN_PROGRESS, message: 'Supply change in progress' });
      return false;
    }
    return true;
  });
  return { pools: pools.slice(0, MAX_CANDIDATE_POOLS), failures };
}

/** Recurrence for one pool; `today` is the pool's civil date, exactly as checkout computes it. */
export function buildPoolRecurrence(
  requirements: CatalogAllocationRequirements,
  pool: Pick<CapacityPool, 'timezone'>,
  planningStartDate: string,
  autoRenew: boolean,
  now: Date,
  config: Pick<CapacityInventoryConfig, 'maxFutureStartDays' | 'horizonMonths'>,
): RecurrencePlan {
  const recurrence = planRecurrence({
    billingPeriod: requirements.billingPeriod,
    autoRenew,
    planningStartDate,
    today: civilDateInTimezone(now, pool.timezone),
    maxFutureStartDays: config.maxFutureStartDays,
    horizonMonths: config.horizonMonths,
    services: requirements.services,
    preferredDays: requirements.visitWindow.preferredDays,
  });
  if (recurrence.totalServiceOccurrences > MAX_MANIFEST_OCCURRENCES) {
    throw capacityError(CAPACITY_ERROR.UNSUPPORTED_PACKAGE_CONFIGURATION, 'Plan exceeds the maximum number of reservable occurrences');
  }
  return recurrence;
}

/** Stored buckets of one pool over the recurrence range, restricted to the package's capacity commitments. */
export async function loadPoolBuckets(
  repository: CandidateRepository,
  capacityPoolId: string,
  recurrence: Pick<RecurrencePlan, 'planningStartDate' | 'planningEndDateExclusive'>,
  commitmentIds: readonly string[],
): Promise<CapacityBucket[]> {
  const from = recurrence.planningStartDate;
  const toInclusive = addDays(recurrence.planningEndDateExclusive, -1);
  const buckets: CapacityBucket[] = [];
  for (const month of eachMonth(from, toInclusive)) {
    buckets.push(...(await repository.listBuckets(capacityPoolId, month, from, toInclusive)));
  }
  if (commitmentIds.length === 0) return buckets;
  const allowed = new Set(commitmentIds);
  return buckets.filter((bucket) => bucketCommitmentIds(bucket).some((id) => allowed.has(id)));
}

/** Visits already sold per date and commitment; only workforce-based supply is counted. */
export async function loadCommercialUsage(
  repository: Pick<CandidateRepository, 'listCommercialUsage'>,
  capacityPoolId: string,
  buckets: readonly CapacityBucket[],
): Promise<Map<string, number>> {
  const dates = buckets.filter((bucket) => bucket.commercialLimits?.length).map((bucket) => bucket.date).sort();
  const usage = new Map<string, number>();
  if (dates.length === 0) return usage;
  const [from, to] = [dates[0], dates[dates.length - 1]];
  for (const month of eachMonth(from, to)) {
    for (const row of await repository.listCommercialUsage(capacityPoolId, month, from, to)) {
      usage.set(commercialUsageKey(row.date, row.commitmentId), row.usedVisits);
    }
  }
  return usage;
}
