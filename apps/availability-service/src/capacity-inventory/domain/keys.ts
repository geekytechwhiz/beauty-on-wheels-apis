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
};

export function monthOf(date: string): string {
  return date.slice(0, 7);
}

export function blockIdFor(localStartTime: string, localEndTime: string): string {
  return `${localStartTime.replace(':', '')}-${localEndTime.replace(':', '')}`;
}
