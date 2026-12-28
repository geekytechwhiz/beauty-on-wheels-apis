import { clockMinutes } from '@api-hub/event-platform';

import {
  ADJUSTMENT_KIND,
  BLOCK_REASON,
  BUCKET_STATUS,
  CAPACITY_UNIT,
  type AdjustmentKind,
  type BlockReason,
  type BucketStatus,
} from './constants';
import type { CommercialLimit, PlannedBlock } from './capacity-plan';
import { resourceKey } from './keys';

/**
 * Stored inventory for one (pool, date, crew, block). Generation owns the
 * supply fields; held/sold belong to the (Phase 3) allocation engine and are
 * carried through every regeneration untouched.
 */
export interface CapacityBucket {
  capacityPoolId: string;
  date: string;
  crewId: string;
  blockId: string;
  timezone: string;
  capacityUnit: typeof CAPACITY_UNIT.CREW_MINUTES;
  localStartTime: string;
  localEndTime: string;
  startAt: string;
  endAt: string;
  productiveIntervalId: string;
  commitmentId: string;
  commitmentVersion: number;
  primaryOfferingId: string;
  supportedOfferingIds: string[];
  productiveMinutes: number;
  sellableMinutes: number;
  bufferMinutes: number;
  heldMinutes: number;
  /** Confirmed demand: paid allocations plus `renewalReservedMinutes`. */
  soldMinutes: number;
  /** Part of `soldMinutes` reserved for unpaid future billing cycles (counted once, inside sold). */
  renewalReservedMinutes?: number;
  /**
   * Allocation line that continues from this block into the next contiguous block of
   * the same productive interval. At most one service may cross a block boundary,
   * which keeps every crew's work physically sequenceable inside its blocks.
   */
  spanOutLineId?: string;
  /** Unallocated minutes that may be sold right now (0 unless status is active). */
  availableMinutes: number;
  /** Held + sold beyond sellable supply. */
  deficitMinutes: number;
  status: BucketStatus;
  blockReasons: BlockReason[];
  /** Supply withdrawn: a later plan no longer contains this block. */
  retired: boolean;
  /** Workforce-based supply: member lane, sharing commitments and their commercial ceilings. */
  laneId?: string;
  commitmentIds?: string[];
  commercialLimits?: CommercialLimit[];
  inventoryRevision: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface BucketChange {
  previous?: CapacityBucket;
  next: CapacityBucket;
  kind: AdjustmentKind;
}

export interface ReconcileContext {
  capacityPoolId: string;
  timezone: string;
  revision: number;
  now: string;
  cancelledCommitmentIds: ReadonlySet<string>;
}

export function bucketKey(bucket: Pick<CapacityBucket, 'date' | 'crewId' | 'blockId'>): string {
  return `${bucket.date}#${bucket.crewId}#${bucket.blockId}`;
}

function demand(bucket: Pick<CapacityBucket, 'heldMinutes' | 'soldMinutes'>): number {
  return bucket.heldMinutes + bucket.soldMinutes;
}

function overlaps(
  left: Pick<CapacityBucket, 'localStartTime' | 'localEndTime'>,
  right: Pick<CapacityBucket, 'localStartTime' | 'localEndTime'>,
): boolean {
  return (
    clockMinutes(left.localStartTime) < clockMinutes(right.localEndTime) &&
    clockMinutes(right.localStartTime) < clockMinutes(left.localEndTime)
  );
}

/**
 * Status precedence: cancelled / closed / superseded (supply withdrawn) >
 * overcommitted (demand exceeds supply) > salesBlocked > active.
 */
export function deriveBalances(
  bucket: Omit<CapacityBucket, 'availableMinutes' | 'deficitMinutes' | 'status'>,
  overlapsNewSupply: boolean,
): Pick<CapacityBucket, 'availableMinutes' | 'deficitMinutes' | 'status'> {
  const deficitMinutes = Math.max(0, demand(bucket) - bucket.sellableMinutes);
  let status: BucketStatus;
  if (bucket.retired) {
    status = bucket.blockReasons.includes(BLOCK_REASON.COMMITMENT_CANCELLED)
      ? BUCKET_STATUS.CANCELLED
      : overlapsNewSupply
        ? BUCKET_STATUS.SUPERSEDED
        : BUCKET_STATUS.CLOSED;
  } else if (deficitMinutes > 0) {
    status = BUCKET_STATUS.OVERCOMMITTED;
  } else if (bucket.blockReasons.length > 0) {
    status = BUCKET_STATUS.SALES_BLOCKED;
  } else {
    status = BUCKET_STATUS.ACTIVE;
  }
  const availableMinutes =
    status === BUCKET_STATUS.ACTIVE ? Math.max(0, bucket.sellableMinutes - demand(bucket)) : 0;
  return { availableMinutes, deficitMinutes, status };
}

/**
 * Balances after a reservation-side demand change (release, migration). Supply
 * fields are untouched; a retired bucket keeps its retirement status (closed /
 * superseded / cancelled) because only generation knows which applies.
 */
export function rebalanceDemand(bucket: CapacityBucket, heldMinutes: number, soldMinutes: number): CapacityBucket {
  const base = { ...bucket, heldMinutes, soldMinutes };
  if (bucket.retired) {
    return {
      ...base,
      availableMinutes: 0,
      deficitMinutes: Math.max(0, heldMinutes + soldMinutes - bucket.sellableMinutes),
      status: bucket.status,
    };
  }
  return { ...base, ...deriveBalances(base, false) };
}

const COMPARED_FIELDS: ReadonlyArray<keyof CapacityBucket> = [
  'localStartTime',
  'localEndTime',
  'startAt',
  'endAt',
  'productiveIntervalId',
  'commitmentId',
  'commitmentVersion',
  'primaryOfferingId',
  'productiveMinutes',
  'sellableMinutes',
  'bufferMinutes',
  'availableMinutes',
  'deficitMinutes',
  'status',
  'retired',
  'timezone',
];

function limitsKey(limits: readonly CommercialLimit[] | undefined): string {
  return (limits ?? []).map((limit) => `${limit.commitmentId}:${limit.maxVisitsPerDay}:${limit.offeringIds.join(',')}`).join('|');
}

/** Every commitment whose supply is in the bucket. */
export function bucketCommitmentIds(bucket: Pick<CapacityBucket, 'commitmentId' | 'commitmentIds'>): string[] {
  return bucket.commitmentIds ?? [bucket.commitmentId];
}

export function bucketChanged(previous: CapacityBucket, next: CapacityBucket): boolean {
  return (
    COMPARED_FIELDS.some((field) => previous[field] !== next[field]) ||
    previous.supportedOfferingIds.join(',') !== next.supportedOfferingIds.join(',') ||
    JSON.stringify(previous.commitmentIds ?? []) !== JSON.stringify(next.commitmentIds ?? []) ||
    limitsKey(previous.commercialLimits) !== limitsKey(next.commercialLimits) ||
    [...previous.blockReasons].sort().join(',') !== [...next.blockReasons].sort().join(',')
  );
}

function adjustmentKind(previous: CapacityBucket | undefined, next: CapacityBucket): AdjustmentKind {
  if (!previous) return ADJUSTMENT_KIND.CREATED;
  if (next.retired && !previous.retired) return ADJUSTMENT_KIND.RETIRED;
  if (next.sellableMinutes > previous.sellableMinutes) return ADJUSTMENT_KIND.INCREASED;
  if (next.sellableMinutes < previous.sellableMinutes) return ADJUSTMENT_KIND.REDUCED;
  return ADJUSTMENT_KIND.STATUS_CHANGED;
}

/**
 * Merges one date's plan into its stored buckets.
 * - Planned blocks update supply fields; held/sold are copied from storage.
 * - Stored blocks absent from the plan are retired (supply 0), never deleted,
 *   so balances and history survive; any demand on them becomes a deficit.
 * - A new block overlapping a retired block that still carries demand is
 *   blocked from sale until that demand is migrated (no double-selling).
 * - Members of a workforce-based team stand in for each other, so unplaced or excess
 *   demand on one member's lane blocks new sales on the whole team for that time.
 * Returns only buckets whose stored representation would change.
 */
export function reconcileDate(
  stored: readonly CapacityBucket[],
  planned: readonly PlannedBlock[],
  context: ReconcileContext,
): BucketChange[] {
  const storedByKey = new Map(stored.map((bucket) => [bucketKey(bucket), bucket]));
  const plannedKeys = new Set(planned.map((block) => bucketKey(block)));

  const retiredWithDemand = stored.filter(
    (bucket) => !plannedKeys.has(bucketKey(bucket)) && demand(bucket) > 0,
  );

  const laneShortfalls: Array<Pick<CapacityBucket, 'crewId' | 'localStartTime' | 'localEndTime'> & { key: string }> = [
    ...retiredWithDemand.filter((bucket) => bucket.laneId !== undefined),
    ...planned
      .filter((block) => block.laneId !== undefined)
      .flatMap((block) => {
        const previous = storedByKey.get(bucketKey(block));
        return previous && demand(previous) > block.sellableMinutes ? [{ ...previous }] : [];
      }),
  ].map((bucket) => ({ crewId: bucket.crewId, localStartTime: bucket.localStartTime, localEndTime: bucket.localEndTime, key: bucketKey(bucket) }));

  const changes: BucketChange[] = [];

  for (const block of planned) {
    const previous = storedByKey.get(bucketKey(block));
    const blockReasons: BlockReason[] = [];
    if (block.salesBlocked) blockReasons.push(BLOCK_REASON.COMMITMENT_SALES_BLOCKED);
    if (block.supplyConflict) blockReasons.push(BLOCK_REASON.SUPPLY_CONFLICT);
    const blockedByCrewUnit = retiredWithDemand.some(
      (old) => (old.laneId === undefined || block.laneId === undefined) && old.crewId === block.crewId && overlaps(old, block),
    );
    const blockedByTeam =
      block.laneId !== undefined &&
      laneShortfalls.some((lane) => lane.key !== bucketKey(block) && lane.crewId === block.crewId && overlaps(lane, block));
    if (blockedByCrewUnit || blockedByTeam) {
      blockReasons.push(BLOCK_REASON.PENDING_ALLOCATION_MIGRATION);
    }
    const base = {
      capacityPoolId: context.capacityPoolId,
      date: block.date,
      crewId: block.crewId,
      blockId: block.blockId,
      timezone: context.timezone,
      capacityUnit: CAPACITY_UNIT.CREW_MINUTES,
      localStartTime: block.localStartTime,
      localEndTime: block.localEndTime,
      startAt: block.startAt,
      endAt: block.endAt,
      productiveIntervalId: block.productiveIntervalId,
      commitmentId: block.commitmentId,
      commitmentVersion: block.commitmentVersion,
      primaryOfferingId: block.primaryOfferingId,
      supportedOfferingIds: block.supportedOfferingIds,
      productiveMinutes: block.productiveMinutes,
      sellableMinutes: block.sellableMinutes,
      bufferMinutes: block.bufferMinutes,
      heldMinutes: previous?.heldMinutes ?? 0,
      soldMinutes: previous?.soldMinutes ?? 0,
      ...(block.laneId !== undefined ? { laneId: block.laneId } : {}),
      ...(block.commitmentIds ? { commitmentIds: block.commitmentIds } : {}),
      ...(block.commercialLimits ? { commercialLimits: block.commercialLimits } : {}),
      ...(previous?.renewalReservedMinutes !== undefined ? { renewalReservedMinutes: previous.renewalReservedMinutes } : {}),
      ...(previous?.spanOutLineId !== undefined ? { spanOutLineId: previous.spanOutLineId } : {}),
      blockReasons,
      retired: false,
      inventoryRevision: context.revision,
      version: previous?.version ?? 0,
      createdAt: previous?.createdAt ?? context.now,
      updatedAt: context.now,
    };
    const next: CapacityBucket = { ...base, ...deriveBalances(base, false) };
    if (!previous || bucketChanged(previous, next)) {
      changes.push({ previous, next, kind: adjustmentKind(previous, next) });
    }
  }

  for (const previous of stored) {
    if (plannedKeys.has(bucketKey(previous))) continue;
    const reason = bucketCommitmentIds(previous).every((id) => context.cancelledCommitmentIds.has(id))
      ? BLOCK_REASON.COMMITMENT_CANCELLED
      : BLOCK_REASON.SUPPLY_REMOVED;
    const base = {
      ...previous,
      productiveMinutes: 0,
      sellableMinutes: 0,
      bufferMinutes: 0,
      blockReasons: [reason],
      retired: true,
      inventoryRevision: context.revision,
      updatedAt: context.now,
    };
    const overlapsNewSupply = planned.some((block) => resourceKey(block) === resourceKey(previous) && overlaps(previous, block));
    const next: CapacityBucket = { ...base, ...deriveBalances(base, overlapsNewSupply) };
    if (bucketChanged(previous, next)) {
      changes.push({ previous, next, kind: adjustmentKind(previous, next) });
    }
  }

  return changes;
}
