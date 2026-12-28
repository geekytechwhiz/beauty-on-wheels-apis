import { clockMinutes } from '@api-hub/event-platform';

import { bucketCommitmentIds, bucketKey, type CapacityBucket } from './capacity-bucket';
import { sellableCrewMinutes, type PlannedBlock } from './capacity-plan';
import { resourceKey } from './keys';

export interface GenerationValidationIssue {
  date: string;
  crewId?: string;
  blockId?: string;
  issue: string;
}

/**
 * Independent read-back check run before an inventory revision is published:
 * the stored buckets for a date must equal the plan, live blocks of one resource
 * (a crew, or one member of a workforce-based team) must not overlap, and each crew-day's sellable minutes must equal the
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
  for (const bucket of live) byCrew.set(resourceKey(bucket), [...(byCrew.get(resourceKey(bucket)) ?? []), bucket]);
  for (const buckets of byCrew.values()) {
    const { crewId } = buckets[0];
    const sorted = [...buckets].sort((left, right) => clockMinutes(left.localStartTime) - clockMinutes(right.localStartTime));
    for (let index = 1; index < sorted.length; index += 1) {
      if (clockMinutes(sorted[index].localStartTime) < clockMinutes(sorted[index - 1].localEndTime)) {
        issues.push({ date, crewId, blockId: sorted[index].blockId, issue: 'overlappingLiveBuckets' });
      }
    }
    if (buckets[0].laneId !== undefined) {
      const productive = buckets.reduce((sum, bucket) => sum + bucket.productiveMinutes, 0);
      const sellable = buckets.reduce((sum, bucket) => sum + bucket.sellableMinutes, 0);
      const percents = buckets.flatMap((bucket) => bucketCommitmentIds(bucket).map((id) => bufferPercentByCommitment.get(id) ?? 0));
      if (sellable !== sellableCrewMinutes(productive, Math.max(...percents))) {
        issues.push({ date, crewId, issue: 'bufferRuleViolated' });
      }
      continue;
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
