import { clockMinutes } from '@api-hub/event-platform';

import { bucketKey, type CapacityBucket } from './capacity-bucket';
import { sellableCrewMinutes, type PlannedBlock } from './capacity-plan';

export interface GenerationValidationIssue {
  date: string;
  crewId?: string;
  blockId?: string;
  issue: string;
}

/**
 * Independent read-back check run before an inventory revision is published:
 * the stored buckets for a date must equal the plan, live blocks of one crew
 * must not overlap, and each crew-day's sellable minutes must equal the
 * conservative buffer rule.
 */
export function validateStoredDate(
  date: string,
  stored: readonly CapacityBucket[],
  planned: readonly PlannedBlock[],
  bufferPercentByCommitment: ReadonlyMap<string, number>,
): GenerationValidationIssue[] {
  const issues: GenerationValidationIssue[] = [];
  const storedByKey = new Map(stored.map((bucket) => [bucketKey(bucket), bucket]));
  const plannedKeys = new Set(planned.map((block) => bucketKey(block)));

  for (const block of planned) {
    const bucket = storedByKey.get(bucketKey(block));
    if (!bucket) {
      issues.push({ date, crewId: block.crewId, blockId: block.blockId, issue: 'plannedBucketMissing' });
      continue;
    }
    if (
      bucket.retired ||
      bucket.productiveMinutes !== block.productiveMinutes ||
      bucket.sellableMinutes !== block.sellableMinutes ||
      bucket.commitmentVersion !== block.commitmentVersion
    ) {
      issues.push({ date, crewId: block.crewId, blockId: block.blockId, issue: 'bucketSupplyMismatch' });
    }
  }

  const live = stored.filter((bucket) => !bucket.retired);
  for (const bucket of live) {
    if (!plannedKeys.has(bucketKey(bucket))) {
      issues.push({ date, crewId: bucket.crewId, blockId: bucket.blockId, issue: 'unplannedLiveBucket' });
    }
  }

  const byCrew = new Map<string, CapacityBucket[]>();
  for (const bucket of live) byCrew.set(bucket.crewId, [...(byCrew.get(bucket.crewId) ?? []), bucket]);
  for (const [crewId, buckets] of byCrew) {
    const sorted = [...buckets].sort((left, right) => clockMinutes(left.localStartTime) - clockMinutes(right.localStartTime));
    for (let index = 1; index < sorted.length; index += 1) {
      if (clockMinutes(sorted[index].localStartTime) < clockMinutes(sorted[index - 1].localEndTime)) {
        issues.push({ date, crewId, blockId: sorted[index].blockId, issue: 'overlappingLiveBuckets' });
      }
    }
    const byCommitment = new Map<string, { productive: number; sellable: number }>();
    for (const bucket of buckets) {
      const totals = byCommitment.get(bucket.commitmentId) ?? { productive: 0, sellable: 0 };
      totals.productive += bucket.productiveMinutes;
      totals.sellable += bucket.sellableMinutes;
      byCommitment.set(bucket.commitmentId, totals);
    }
    for (const [commitmentId, totals] of byCommitment) {
      const bufferPercent = bufferPercentByCommitment.get(commitmentId);
      if (bufferPercent === undefined) continue;
      if (totals.sellable !== sellableCrewMinutes(totals.productive, bufferPercent)) {
        issues.push({ date, crewId, issue: 'bufferRuleViolated' });
      }
    }
  }
  return issues;
}
