import { createHash } from 'node:crypto';

import { bucketKey } from './capacity-bucket';
import { canonicalJson } from './supply-snapshot';
import type { AllocationManifest, AllocationManifestLine } from './reservation-records';

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function checksumOf(value: unknown): string {
  return sha256(canonicalJson(value));
}

/**
 * Identity of one planned wash: plan, service and the date it was first planned for. A service has at
 * most one live visit per date; the ordinal only rises when an earlier visit on that date was given back. Crew, schedule version and later rescheduling are
 * deliberately not part of it: the same wash keeps its identity whoever does it and wherever it moves.
 */
export function occurrenceIdFor(planId: string, serviceId: string, originalDate: string, ordinal = 1): string {
  return sha256([planId, serviceId, originalDate, ordinal].join('|')).slice(0, 32);
}

/** Fields covered by the manifest checksum: everything except the checksum itself. */
export function manifestChecksum(
  header: Omit<AllocationManifest, 'checksum'>,
  lines: readonly AllocationManifestLine[],
): string {
  return checksumOf({ header, lines });
}

export interface ChunkAllocationRef {
  ordinal: number;
  part: number;
  capacityPoolId: string;
  date: string;
  crewId: string;
  blockId: string;
  /** The allocation also updates a commercial usage counter. */
  commercial?: boolean;
}

/**
 * Deterministic partition of a reservation's allocations into transaction chunks.
 * Allocations sharing a bucket always land in the same chunk (a transaction may
 * not touch one item twice and a bucket update must aggregate all of its minutes).
 * A chunk costs one write per distinct bucket plus one per ownership record and at most
 * one per commercially counted visit.
 * Returns chunk index per `ordinal#part`, or null when one bucket group alone exceeds the limit.
 */
export function partitionChunks(allocations: readonly ChunkAllocationRef[], maxWrites: number): Map<string, number> | null {
  const groups = new Map<string, ChunkAllocationRef[]>();
  for (const allocation of allocations) {
    const key = `${allocation.capacityPoolId}#${bucketKey(allocation)}`;
    const group = groups.get(key) ?? [];
    group.push(allocation);
    groups.set(key, group);
  }
  const ordered = [...groups.values()].sort((left, right) => {
    const a = Math.min(...left.map((item) => item.ordinal));
    const b = Math.min(...right.map((item) => item.ordinal));
    return a - b;
  });
  const result = new Map<string, number>();
  let chunk = 0;
  let used = 0;
  for (const group of ordered) {
    const cost = 1 + group.length + group.filter((item) => item.commercial).length;
    if (cost > maxWrites) return null;
    if (used + cost > maxWrites) {
      chunk += 1;
      used = 0;
    }
    used += cost;
    for (const allocation of group) result.set(`${allocation.ordinal}#${allocation.part}`, chunk);
  }
  return result;
}
