/**
 * Capacity inventory keys on the existing availability table. GSI1 is shared
 * with hold expiry and community visits; capacity uses its own GSI1PK
 * namespaces and sets them only while an item needs attention (sparse).
 */

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

export const CapacityKeys = {
  poolPk(poolId: string): string {
    return `CAPACITY_POOL#${poolId}`;
  },
  poolMetaSk(): string {
    return 'META';
  },
  contributorSk(commitmentId: string): string {
    return `CONTRIBUTOR#${commitmentId}`;
  },
  contributorPrefix(): string {
    return 'CONTRIBUTOR#';
  },
  generationSk(revision: number): string {
    return `GENERATION#${pad(revision, 8)}`;
  },
  generationPrefix(): string {
    return 'GENERATION#';
  },
  conflictSk(conflictId: string): string {
    return `CONFLICT#${conflictId}`;
  },
  conflictPrefix(): string {
    return 'CONFLICT#';
  },

  /** Monthly bucket partition: a 6-month range is at most 7 bounded queries. */
  bucketPk(poolId: string, month: string): string {
    return `CAPACITY_POOL#${poolId}#MONTH#${month}`;
  },
  bucketSk(date: string, crewId: string, blockId: string): string {
    return `DATE#${date}#CREW#${crewId}#BLOCK#${blockId}`;
  },
  /** Visits sold per date against one commitment's commercial ceiling, next to the date's buckets. */
  commercialUsageSk(date: string, commitmentId: string): string {
    return `COMMERCIAL#${date}#${commitmentId}`;
  },
  commercialUsageFrom(date: string): string {
    return `COMMERCIAL#${date}`;
  },
  commercialUsageTo(date: string): string {
    return `COMMERCIAL#${date}~`;
  },
  bucketDatePrefix(date: string): string {
    return `DATE#${date}#`;
  },
  bucketDateFrom(date: string): string {
    return `DATE#${date}`;
  },
  /** Upper bound for BETWEEN; '~' sorts after '#'. */
  bucketDateTo(date: string): string {
    return `DATE#${date}~`;
  },
  adjustmentSk(date: string, revision: number, crewId: string, blockId: string): string {
    return `ADJUSTMENT#${date}#${pad(revision, 8)}#${crewId}#${blockId}`;
  },

  chunkPk(poolId: string, revision: number): string {
    return `CAPACITY_GENERATION#${poolId}#${pad(revision, 8)}`;
  },
  chunkSk(month: string): string {
    return `CHUNK#${month}`;
  },

  commitmentPk(commitmentId: string): string {
    return `CAPACITY_COMMITMENT#${commitmentId}`;
  },
  commitmentStateSk(): string {
    return 'STATE';
  },
  supplySk(version: number): string {
    return `SUPPLY#${pad(version, 6)}`;
  },
  supplyPrefix(): string {
    return 'SUPPLY#';
  },

  /** Pointer rows. Pool META is authoritative; pointers only carry ids. */
  communityPk(communityId: string): string {
    return `COMMUNITY#${communityId}`;
  },
  vendorPk(vendorId: string): string {
    return `VENDOR#${vendorId}`;
  },
  poolPointerSk(poolId: string): string {
    return `CAPACITY_POOL#${poolId}`;
  },
  poolPointerPrefix(): string {
    return 'CAPACITY_POOL#';
  },

  /** GSI1 namespaces (sparse). */
  generationWorkGsiPk(): string {
    return 'CAPACITY_GENERATION_WORK';
  },
  generationWorkGsiSk(nextAttemptAt: string, poolId: string, revision: number): string {
    return `${nextAttemptAt}#${poolId}#${pad(revision, 8)}`;
  },
  generationAttentionGsiPk(): string {
    return 'CAPACITY_GENERATION_ATTENTION';
  },
  horizonGsiPk(): string {
    return 'CAPACITY_POOL_HORIZON';
  },
  horizonGsiSk(dueAt: string, poolId: string): string {
    return `${dueAt}#${poolId}`;
  },
  conflictGsiPk(): string {
    return 'CAPACITY_CONFLICT_OPEN';
  },
  conflictGsiSk(detectedAt: string, poolId: string, conflictId: string): string {
    return `${detectedAt}#${poolId}#${conflictId}`;
  },
  overcommittedGsiPk(): string {
    return 'CAPACITY_OVERCOMMITTED';
  },
  overcommittedGsiSk(date: string, poolId: string, sk: string): string {
    return `${date}#${poolId}#${sk}`;
  },
  pendingCommitmentGsiPk(): string {
    return 'CAPACITY_COMMITMENT_PENDING';
  },
  pendingCommitmentGsiSk(updatedAt: string, commitmentId: string): string {
    return `${updatedAt}#${commitmentId}`;
  },

  // ---------------------------------------------------------------------------
  // Phase 3 reservation engine
  // ---------------------------------------------------------------------------

  manifestPk(manifestId: string): string {
    return `CAPACITY_MANIFEST#${manifestId}`;
  },
  manifestMetaSk(): string {
    return 'META';
  },
  manifestLineSk(ordinal: number): string {
    return `LINE#${pad(ordinal, 5)}`;
  },
  manifestLinePrefix(): string {
    return 'LINE#';
  },

  reservationPk(reservationId: string): string {
    return `CAPACITY_RESERVATION#${reservationId}`;
  },
  reservationMetaSk(): string {
    return 'META';
  },
  allocationSk(ordinal: number, part: number): string {
    return `ALLOC#${pad(ordinal, 5)}#${pad(part, 2)}`;
  },
  allocationPrefix(): string {
    return 'ALLOC#';
  },
  reservationChunkSk(operation: string, operationId: string, chunkIndex: number): string {
    return `CHUNK#${operation}#${operationId}#${pad(chunkIndex, 4)}`;
  },
  reservationChunkPrefix(operation: string, operationId: string): string {
    return `CHUNK#${operation}#${operationId}#`;
  },
  migrationSk(migrationId: string): string {
    return `MIGRATION#${migrationId}`;
  },

  planPk(planId: string): string {
    return `CAPACITY_PLAN#${planId}`;
  },
  planReservationSk(createdAt: string, reservationId: string): string {
    return `RESERVATION#${createdAt}#${reservationId}`;
  },
  planReservationPrefix(): string {
    return 'RESERVATION#';
  },
  paymentAttemptPk(paymentAttemptId: string): string {
    return `CAPACITY_PAYMENT_ATTEMPT#${paymentAttemptId}`;
  },
  paymentAttemptSk(): string {
    return 'RESERVATION';
  },
  idempotencyPk(scope: string, keyHash: string): string {
    return `CAPACITY_IDEMPOTENCY#${scope}#${keyHash}`;
  },
  idempotencySk(): string {
    return 'META';
  },
  supplyFenceSk(fenceId: string): string {
    return `SUPPLY_FENCE#${fenceId}`;
  },

  /** GSI1: active ownership per pool-date, so a crew/date impact never scans reservations. */
  ownerGsiPk(capacityPoolId: string, date: string): string {
    return `CAPACITY_OWNER#${capacityPoolId}#${date}`;
  },
  ownerGsiSk(crewId: string, blockId: string, reservationId: string, ordinal: number, part: number): string {
    return `${crewId}#${blockId}#${reservationId}#${pad(ordinal, 5)}#${pad(part, 2)}`;
  },
  ownerGsiBucketPrefix(crewId: string, blockId: string): string {
    return `${crewId}#${blockId}#`;
  },
  reservationExpiryGsiPk(): string {
    return 'CAPACITY_RESERVATION_EXPIRY';
  },
  reservationWorkGsiPk(): string {
    return 'CAPACITY_RESERVATION_WORK';
  },
  reservationAttentionGsiPk(): string {
    return 'CAPACITY_RESERVATION_ATTENTION';
  },
  reservationDueGsiSk(dueAt: string, reservationId: string): string {
    return `${dueAt}#${reservationId}`;
  },
  supplyFenceGsiPk(): string {
    return 'CAPACITY_SUPPLY_FENCE_ACTIVE';
  },
  supplyFenceGsiSk(expiresAt: string, capacityPoolId: string, fenceId: string): string {
    return `${expiresAt}#${capacityPoolId}#${fenceId}`;
  },

  // ---------------------------------------------------------------------------
  // Phase 6 activation registry and legacy obligation migration
  // ---------------------------------------------------------------------------

  activationScopePk(scopeId: string): string {
    return `CAPACITY_ACTIVATION#${scopeId}`;
  },
  activationMetaSk(): string {
    return 'META';
  },
  activationHistorySk(sequence: number): string {
    return `HISTORY#${pad(sequence, 8)}`;
  },
  activationHistoryPrefix(): string {
    return 'HISTORY#';
  },
  /** Community → scope pointer; one scope per community. */
  activationCommunityPk(communityId: string): string {
    return `CAPACITY_ACTIVATION_COMMUNITY#${communityId}`;
  },
  /** Vendor → scope pointer; legacy reservations consult it before debiting a vendor's crews. */
  activationVendorPk(vendorId: string): string {
    return `CAPACITY_ACTIVATION_VENDOR#${vendorId}`;
  },
  /** Pool fence row, kept off pool META so inventory generation never rewrites it. */
  poolActivationSk(): string {
    return 'ACTIVATION';
  },
  migrationRunPk(migrationId: string): string {
    return `CAPACITY_MIGRATION_RUN#${migrationId}`;
  },
  migrationRunMetaSk(): string {
    return 'META';
  },
  migrationObligationSk(obligationId: string): string {
    return `OBLIGATION#${obligationId}`;
  },
  migrationObligationPrefix(): string {
    return 'OBLIGATION#';
  },

  // ---------------------------------------------------------------------------
  // Phase 5 package availability projections
  // ---------------------------------------------------------------------------

  /**
   * Projections live in the community partition next to the pool pointers
   * (`CAPACITY_POOL#…`) and community visits (`CVISIT…`); the prefix keeps them
   * range-queryable by planning start date without a new index.
   */
  availabilityProjectionSk(planningStartDate: string, packageId: string, profileHash: string): string {
    return `AVAILABILITY#${planningStartDate}#${packageId}#${profileHash}`;
  },
  availabilityProjectionFrom(planningStartDate: string): string {
    return `AVAILABILITY#${planningStartDate}`;
  },
  availabilityProjectionTo(): string {
    return 'AVAILABILITY#~';
  },
  /** Per-pool inventory mutation watermark, separate from pool META so holds never contend on it. */
  availabilityWatermarkSk(): string {
    return 'AVAILABILITY_WATERMARK';
  },
  /**
   * GSI1 (sparse): projections that need recomputation, ordered by due time.
   * Without a shard this is the Phase 5 single partition, which workers still
   * drain so items queued before sharding are never stranded.
   */
  availabilityWorkGsiPk(shard?: number): string {
    return shard === undefined ? 'AVAILABILITY_PROJECTION_WORK' : `AVAILABILITY_PROJECTION_WORK#${pad(shard, 2)}`;
  },
  availabilityWorkGsiSk(dueAt: string, communityId: string, sk: string): string {
    return `${dueAt}#${communityId}#${sk}`;
  },

  /** Durable continuation of a community invalidation that did not finish inside one stream invocation. */
  availabilityFanOutSk(taskId: string): string {
    return `AVAILABILITY_FANOUT#${taskId}`;
  },
  availabilityFanOutGsiPk(): string {
    return 'AVAILABILITY_FANOUT_WORK';
  },
  availabilityFanOutGsiSk(dueAt: string, communityId: string, taskId: string): string {
    return `${dueAt}#${communityId}#${taskId}`;
  },

  /** One row per community that has ever had a projection, so reconciliation can be scheduled without scans. */
  availabilityCommunityRegistryPk(): string {
    return 'AVAILABILITY_COMMUNITY_REGISTRY';
  },
  availabilityCommunityRegistrySk(communityId: string): string {
    return `COMMUNITY#${communityId}`;
  },
  availabilityReconcileCursorSk(): string {
    return 'RECONCILE_CURSOR';
  },
};

/** Stable FNV-1a shard for a projection storage key; the shard must never change for a given key. */
export function availabilityWorkShard(storageKey: string, shardCount: number): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < storageKey.length; index += 1) {
    hash ^= storageKey.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % shardCount;
}

export const AVAILABILITY_WORK_SHARDS = 8;

export function monthOf(date: string): string {
  return date.slice(0, 7);
}

export function blockIdFor(localStartTime: string, localEndTime: string): string {
  return `${localStartTime.replace(':', '')}-${localEndTime.replace(':', '')}`;
}

/** Block id of one member's block; unique next to the same interval of another member. */
export function laneBlockId(localStartTime: string, localEndTime: string, laneId: string): string {
  return `${blockIdFor(localStartTime, localEndTime)}~${laneId}`;
}

/** The physical resource behind a block: the crew as a unit, or one member of a workforce-based team. */
export function resourceKey(block: { crewId: string; laneId?: string }): string {
  return block.laneId ? `${block.crewId}~${block.laneId}` : block.crewId;
}
