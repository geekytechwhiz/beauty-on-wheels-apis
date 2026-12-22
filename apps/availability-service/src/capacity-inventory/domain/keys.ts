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
};

export function monthOf(date: string): string {
  return date.slice(0, 7);
}

export function blockIdFor(localStartTime: string, localEndTime: string): string {
  return `${localStartTime.replace(':', '')}-${localEndTime.replace(':', '')}`;
}
