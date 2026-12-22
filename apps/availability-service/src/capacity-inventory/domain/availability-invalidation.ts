import { CAPACITY_ENTITY } from './constants';

type Image = Record<string, unknown> | undefined;

function sortedList(value: unknown): string {
  return Array.isArray(value) ? [...value].map(String).sort().join(',') : '';
}

/**
 * Everything the planner and the count classification read from a bucket.
 * Demand enters only through `availableMinutes` and whether any demand exists
 * (chain middles must be empty), so a hold turning into a sale with identical
 * balances does not change feasibility.
 */
function bucketFingerprint(image: Record<string, unknown>): string {
  const demand = Number(image.heldMinutes ?? 0) + Number(image.soldMinutes ?? 0);
  return JSON.stringify([
    image.status,
    image.retired,
    image.availableMinutes,
    image.sellableMinutes,
    demand > 0,
    image.spanOutLineId !== undefined,
    image.primaryOfferingId,
    sortedList(image.supportedOfferingIds),
    image.localStartTime,
    image.localEndTime,
    image.productiveIntervalId,
    image.commitmentId,
    sortedList(image.blockReasons),
  ]);
}

/** Pool fields that decide whether the pool is a sellable candidate and how far it is covered. */
function poolFingerprint(image: Record<string, unknown>): string {
  return JSON.stringify([
    image.inventoryMode,
    image.activeInventoryRevision,
    image.desiredInventoryRevision,
    image.supplyFenceId,
    image.supplyFenceExpiresAt,
    image.coverageThrough,
    image.communityId,
    image.vendorId,
    image.timezone,
  ]);
}

/** Who must be invalidated for one feasibility-relevant change. */
export interface InvalidationScope {
  capacityPoolId: string;
  /** Communities and vendors named by either image; a moved or removed pool still reaches its old community. */
  communityIds: string[];
  vendorIds: string[];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * Like {@link affectedPoolId}, but also carries the community and vendor named
 * by the old and new pool images. Bucket images name neither, so callers
 * resolve those from the pool record.
 */
export function invalidationScopeOf(oldImage: Image, newImage: Image): InvalidationScope | undefined {
  const capacityPoolId = affectedPoolId(oldImage, newImage);
  if (!capacityPoolId) return undefined;
  const communityIds = new Set<string>();
  const vendorIds = new Set<string>();
  for (const image of [oldImage, newImage]) {
    if (!image || image.entityType !== CAPACITY_ENTITY.POOL) continue;
    const communityId = text(image.communityId);
    const vendorId = text(image.vendorId);
    if (communityId) communityIds.add(communityId);
    if (vendorId) vendorIds.add(vendorId);
  }
  return { capacityPoolId, communityIds: [...communityIds].sort(), vendorIds: [...vendorIds].sort() };
}

/**
 * The pool whose package availability may have changed because of one stream
 * record, or undefined when the change cannot affect feasibility.
 */
export function affectedPoolId(oldImage: Image, newImage: Image): string | undefined {
  const image = newImage ?? oldImage;
  if (!image) return undefined;
  const entityType = image.entityType;
  const poolId = typeof image.capacityPoolId === 'string' ? image.capacityPoolId : undefined;
  if (!poolId) return undefined;
  if (entityType === CAPACITY_ENTITY.BUCKET) {
    if (!oldImage || !newImage) return poolId;
    return bucketFingerprint(oldImage) === bucketFingerprint(newImage) ? undefined : poolId;
  }
  if (entityType === CAPACITY_ENTITY.POOL) {
    if (!oldImage || !newImage) return poolId;
    return poolFingerprint(oldImage) === poolFingerprint(newImage) ? undefined : poolId;
  }
  return undefined;
}
