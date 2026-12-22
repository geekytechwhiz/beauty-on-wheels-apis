import {
  clockMinutes,
  elapsedZonedMinutes,
  formatClockMinutes,
  productiveSegments,
  resolveCrewDaySchedules,
  zonedTimeToUtcMs,
  type MinuteInterval,
  type VendorCommitmentSupply,
} from '@api-hub/event-platform';

import { blockIdFor } from './keys';

/** One commitment version feeding a pool. Cancelled contributions supply nothing. */
export interface PoolContribution {
  commitmentId: string;
  commitmentVersion: number;
  cancelled: boolean;
  supply: VendorCommitmentSupply;
}

/**
 * A sellable unit: one crew, one civil date, one contiguous productive block.
 * Blocks of the same crew and date never overlap, so a crew-minute is counted
 * exactly once however visit windows are later drawn over the day.
 */
export interface PlannedBlock {
  date: string;
  crewId: string;
  blockId: string;
  localStartTime: string;
  localEndTime: string;
  startAt: string;
  endAt: string;
  /** Blocks sharing this id are back-to-back pieces of one uninterrupted productive interval. */
  productiveIntervalId: string;
  productiveMinutes: number;
  sellableMinutes: number;
  bufferMinutes: number;
  commitmentId: string;
  commitmentVersion: number;
  salesBlocked: boolean;
  /** Another commitment also claims minutes of this crew on this date. */
  supplyConflict: boolean;
  primaryOfferingId: string;
  supportedOfferingIds: string[];
}

export interface DuplicateContribution {
  date: string;
  crewId: string;
  commitmentId: string;
  overlappingCommitmentId: string;
  overlapStartTime: string;
  overlapEndTime: string;
}

export interface DatePlan {
  blocks: PlannedBlock[];
  duplicates: DuplicateContribution[];
}

/**
 * Conservative integer buffer: the sellable share of a crew-day is rounded down,
 * so the buffer is never smaller than requested.
 *   sellable = floor(productive × (100 − bufferPercent) / 100)
 */
export function sellableCrewMinutes(productiveMinutes: number, bufferPercent: number): number {
  return Math.floor((productiveMinutes * (100 - bufferPercent)) / 100);
}

/**
 * Spreads `total` over parts proportionally to `weights` (largest remainder,
 * ties to the earlier part). Shares sum exactly to `total` and never exceed their weight.
 */
export function allocateProportionally(total: number, weights: readonly number[]): number[] {
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  if (weightSum === 0) return weights.map(() => 0);
  const shares = weights.map((weight) => Math.floor((total * weight) / weightSum));
  const remainders = weights.map((weight, index) => ({ index, remainder: (total * weight) % weightSum }));
  let leftover = total - shares.reduce((sum, share) => sum + share, 0);
  remainders.sort((left, right) => right.remainder - left.remainder || left.index - right.index);
  for (const { index } of remainders) {
    if (leftover <= 0) break;
    shares[index] += 1;
    leftover -= 1;
  }
  return shares;
}

function subtractIntervals(
  segment: MinuteInterval,
  claimed: readonly MinuteInterval[],
): { remaining: MinuteInterval[]; overlapped: boolean } {
  let pieces: MinuteInterval[] = [{ ...segment }];
  let overlapped = false;
  for (const taken of claimed) {
    const next: MinuteInterval[] = [];
    for (const piece of pieces) {
      if (taken.end <= piece.start || taken.start >= piece.end) {
        next.push(piece);
        continue;
      }
      overlapped = true;
      if (taken.start > piece.start) next.push({ start: piece.start, end: taken.start });
      if (taken.end < piece.end) next.push({ start: taken.end, end: piece.end });
    }
    pieces = next;
  }
  return { remaining: pieces, overlapped };
}

/** Cuts a productive segment at the pool's configured local boundaries (minutes after midnight). */
export function splitAtBoundaries(segment: MinuteInterval, boundaries: readonly number[]): MinuteInterval[] {
  const cuts = boundaries.filter((cut) => cut > segment.start && cut < segment.end);
  const pieces: MinuteInterval[] = [];
  let cursor = segment.start;
  for (const cut of cuts) {
    pieces.push({ start: cursor, end: cut });
    cursor = cut;
  }
  pieces.push({ start: cursor, end: segment.end });
  return pieces;
}

export function contributionOrder(left: PoolContribution, right: PoolContribution): number {
  if (left.supply.effectiveFrom !== right.supply.effectiveFrom) {
    return left.supply.effectiveFrom < right.supply.effectiveFrom ? -1 : 1;
  }
  return left.commitmentId < right.commitmentId ? -1 : left.commitmentId > right.commitmentId ? 1 : 0;
}

/**
 * Inventory blocks for one civil date. Contributions are applied in a fixed
 * order (earliest effective start, then id); minutes a crew already contributes
 * on that date are not counted again and are reported as duplicates.
 */
export function planDate(
  contributions: readonly PoolContribution[],
  date: string,
  boundaries: readonly number[],
): DatePlan {
  const blocks: PlannedBlock[] = [];
  const duplicates: DuplicateContribution[] = [];
  const claimed = new Map<string, Array<MinuteInterval & { commitmentId: string }>>();

  for (const contribution of [...contributions].sort(contributionOrder)) {
    const { supply } = contribution;
    if (contribution.cancelled || date < supply.effectiveFrom || date > supply.effectiveTo) continue;

    for (const schedule of resolveCrewDaySchedules(supply, supply.crewIds, date)) {
      const crewClaims = claimed.get(schedule.crewId) ?? [];
      const pieces: Array<MinuteInterval & { productiveIntervalId: string; minutes: number }> = [];
      for (const segment of productiveSegments(schedule)) {
        const { remaining, overlapped } = subtractIntervals(segment, crewClaims);
        if (overlapped) {
          for (const other of crewClaims) {
            if (!(other.start < segment.end && other.end > segment.start)) continue;
            duplicates.push({
              date,
              crewId: schedule.crewId,
              commitmentId: contribution.commitmentId,
              overlappingCommitmentId: other.commitmentId,
              overlapStartTime: formatClockMinutes(Math.max(other.start, segment.start)),
              overlapEndTime: formatClockMinutes(Math.min(other.end, segment.end)),
            });
          }
        }
        for (const part of remaining) {
          const productiveIntervalId = blockIdFor(formatClockMinutes(part.start), formatClockMinutes(part.end));
          for (const piece of splitAtBoundaries(part, boundaries)) {
            const minutes = elapsedZonedMinutes(date, piece, supply.timezone);
            if (minutes > 0) pieces.push({ ...piece, productiveIntervalId, minutes });
          }
        }
        crewClaims.push(...remaining.map((part) => ({ ...part, commitmentId: contribution.commitmentId })));
      }
      claimed.set(schedule.crewId, crewClaims);
      if (pieces.length === 0) continue;

      const productive = pieces.reduce((sum, piece) => sum + piece.minutes, 0);
      const sellableShares = allocateProportionally(
        sellableCrewMinutes(productive, supply.operationalBufferPercent),
        pieces.map((piece) => piece.minutes),
      );
      pieces.forEach((piece, index) => {
        const localStartTime = formatClockMinutes(piece.start);
        const localEndTime = formatClockMinutes(piece.end);
        blocks.push({
          date,
          crewId: schedule.crewId,
          blockId: blockIdFor(localStartTime, localEndTime),
          localStartTime,
          localEndTime,
          startAt: new Date(zonedTimeToUtcMs(date, piece.start, supply.timezone)).toISOString(),
          endAt: new Date(zonedTimeToUtcMs(date, piece.end, supply.timezone)).toISOString(),
          productiveIntervalId: piece.productiveIntervalId,
          productiveMinutes: piece.minutes,
          sellableMinutes: sellableShares[index],
          bufferMinutes: piece.minutes - sellableShares[index],
          commitmentId: contribution.commitmentId,
          commitmentVersion: contribution.commitmentVersion,
          salesBlocked: supply.salesBlocked,
          supplyConflict: false,
          primaryOfferingId: supply.primaryOfferingId,
          supportedOfferingIds: [...supply.supportedOfferingIds],
        });
      });
    }
  }

  // Earlier-effective supply still counts each minute once, but the whole crew-date
  // stays unsellable until the overlap is resolved: neither commitment is trusted.
  const conflictedCrews = new Set(duplicates.map((duplicate) => duplicate.crewId));
  for (const block of blocks) {
    if (conflictedCrews.has(block.crewId)) block.supplyConflict = true;
  }

  blocks.sort((left, right) =>
    left.crewId === right.crewId
      ? left.localStartTime < right.localStartTime ? -1 : 1
      : left.crewId < right.crewId ? -1 : 1,
  );
  return { blocks, duplicates };
}

/** Parses `HH:mm,HH:mm` boundary configuration into sorted unique minutes. */
export function parseBlockBoundaries(value: string | undefined): number[] {
  if (!value?.trim()) return [];
  const minutes = value.split(',').map((part) => {
    const text = part.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) {
      throw new Error(`Invalid capacity block boundary "${text}" (expected HH:mm)`);
    }
    return clockMinutes(text);
  });
  return [...new Set(minutes)].sort((left, right) => left - right);
}
