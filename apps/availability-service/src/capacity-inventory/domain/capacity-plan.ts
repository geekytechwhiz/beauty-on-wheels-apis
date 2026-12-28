import {
  clockMinutes,
  elapsedZonedMinutes,
  formatClockMinutes,
  productiveSegments,
  resolveCrewDaySchedules,
  resolveWorkforceLanes,
  zonedTimeToUtcMs,
  type MinuteInterval,
  type CommitmentWorkforce,
  type VendorCommitmentSupply,
} from '@api-hub/event-platform';

import { blockIdFor, laneBlockId, resourceKey } from './keys';

/** One commitment version feeding a pool. Cancelled contributions supply nothing. */
export interface PoolContribution {
  commitmentId: string;
  commitmentVersion: number;
  cancelled: boolean;
  supply: VendorCommitmentSupply;
}

/** Commercial ceiling of one commitment: visits of its offerings that may be sold per date (null = no ceiling). */
export interface CommercialLimit {
  commitmentId: string;
  offeringIds: string[];
  maxVisitsPerDay: number | null;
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
  /**
   * Workforce-based supply only: the member this block belongs to. Each member is an
   * independent worker, so blocks of different lanes may overlap in time.
   */
  laneId?: string;
  /** Workforce-based supply only: every commitment sharing these minutes. */
  commitmentIds?: string[];
  commercialLimits?: CommercialLimit[];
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

type WorkforceSupply = VendorCommitmentSupply & { workforce: CommitmentWorkforce };
type WorkforceContribution = PoolContribution & { supply: WorkforceSupply };

export function isWorkforceContribution(contribution: PoolContribution): contribution is WorkforceContribution {
  return contribution.supply.workforce !== undefined;
}

/** `date#memberId` pairs of staff who declared themselves unavailable. */
export function staffDateKey(date: string, memberId: string): string {
  return `${date}#${memberId}`;
}

export interface PlanOptions {
  unavailableStaff?: ReadonlySet<string>;
}

function covers(segments: readonly MinuteInterval[], start: number, end: number): boolean {
  return segments.some((segment) => segment.start <= start && segment.end >= end);
}

/**
 * Workforce blocks of one team on one date. Commitments of a team share its members:
 * a member's day is cut at every point where the set of commitments changes and each
 * piece is counted once, sellable to the offerings of every commitment covering it.
 * The member's sellable budget is floor(productive x (100 - buffer) / 100), using the
 * largest buffer among the commitments, so visits are never assumed to be split
 * between members.
 */
function planTeamDate(
  contributions: readonly WorkforceContribution[],
  crewId: string,
  date: string,
  boundaries: readonly number[],
  options: PlanOptions,
): PlannedBlock[] {
  const lanes = new Map<string, Array<{ contribution: WorkforceContribution; segments: MinuteInterval[]; offeringIds: string[] }>>();
  const breaks: MinuteInterval[] = [];
  for (const contribution of contributions) {
    const teamLanes = resolveWorkforceLanes(contribution.supply, date);
    if (teamLanes.length > 0) breaks.push(...resolveCrewDaySchedules(contribution.supply, [crewId], date)[0].breaks);
    for (const lane of teamLanes) {
      if (options.unavailableStaff?.has(staffDateKey(date, lane.memberId))) continue;
      const list = lanes.get(lane.memberId) ?? [];
      list.push({ contribution, segments: lane.segments, offeringIds: lane.offeringIds });
      lanes.set(lane.memberId, list);
    }
  }

  const blocks: PlannedBlock[] = [];
  for (const laneId of [...lanes.keys()].sort()) {
    const sources = lanes.get(laneId)!;
    const cuts = [
      ...new Set([...sources.flatMap((source) => source.segments), ...breaks].flatMap((segment) => [segment.start, segment.end]).concat(boundaries)),
    ].sort((left, right) => left - right);
    const pieces: Array<MinuteInterval & { sources: typeof sources; minutes: number; runStart: number }> = [];
    for (let index = 0; index + 1 < cuts.length; index += 1) {
      const [start, end] = [cuts[index], cuts[index + 1]];
      if (breaks.some((pause) => pause.start < end && pause.end > start)) continue;
      const covering = sources.filter((source) => covers(source.segments, start, end));
      if (covering.length === 0) continue;
      const timezone = covering[0].contribution.supply.timezone;
      const minutes = elapsedZonedMinutes(date, { start, end }, timezone);
      if (minutes <= 0) continue;
      const previous = pieces[pieces.length - 1];
      pieces.push({ start, end, sources: covering, minutes, runStart: previous && previous.end === start ? previous.runStart : start });
    }
    if (pieces.length === 0) continue;

    const buffer = Math.max(...pieces.flatMap((piece) => piece.sources.map((source) => source.contribution.supply.operationalBufferPercent)));
    const productive = pieces.reduce((sum, piece) => sum + piece.minutes, 0);
    const shares = allocateProportionally(sellableCrewMinutes(productive, buffer), pieces.map((piece) => piece.minutes));
    pieces.forEach((piece, index) => {
      const open = piece.sources.filter((source) => !source.contribution.supply.salesBlocked);
      const selling = open.length > 0 ? open : piece.sources;
      const lead = selling[0];
      const offerings = [...new Set(selling.flatMap((source) => source.offeringIds))];
      const runEnd = Math.max(...pieces.filter((other) => other.runStart === piece.runStart).map((other) => other.end));
      const localStartTime = formatClockMinutes(piece.start);
      const localEndTime = formatClockMinutes(piece.end);
      const { supply } = lead.contribution;
      const commercialLimits = selling.map((source) => ({
        commitmentId: source.contribution.commitmentId,
        offeringIds: [...source.contribution.supply.supportedOfferingIds],
        maxVisitsPerDay: source.contribution.supply.workforce.maxVisitsPerDay,
      }));
      blocks.push({
        date,
        crewId,
        laneId,
        blockId: laneBlockId(localStartTime, localEndTime, laneId),
        localStartTime,
        localEndTime,
        startAt: new Date(zonedTimeToUtcMs(date, piece.start, supply.timezone)).toISOString(),
        endAt: new Date(zonedTimeToUtcMs(date, piece.end, supply.timezone)).toISOString(),
        productiveIntervalId: laneBlockId(formatClockMinutes(piece.runStart), formatClockMinutes(runEnd), laneId),
        productiveMinutes: piece.minutes,
        sellableMinutes: shares[index],
        bufferMinutes: piece.minutes - shares[index],
        commitmentId: lead.contribution.commitmentId,
        commitmentVersion: lead.contribution.commitmentVersion,
        salesBlocked: open.length === 0,
        supplyConflict: false,
        primaryOfferingId: offerings.includes(supply.primaryOfferingId) ? supply.primaryOfferingId : offerings[0],
        supportedOfferingIds: offerings,
        commitmentIds: piece.sources.map((source) => source.contribution.commitmentId).sort(),
        commercialLimits,
      });
    });
  }
  return blocks;
}

function planWorkforce(
  contributions: readonly PoolContribution[],
  date: string,
  boundaries: readonly number[],
  options: PlanOptions,
): PlannedBlock[] {
  const byTeam = new Map<string, WorkforceContribution[]>();
  for (const contribution of [...contributions].sort(contributionOrder)) {
    if (!isWorkforceContribution(contribution) || contribution.cancelled) continue;
    if (date < contribution.supply.effectiveFrom || date > contribution.supply.effectiveTo) continue;
    const { teamId } = contribution.supply.workforce;
    byTeam.set(teamId, [...(byTeam.get(teamId) ?? []), contribution]);
  }
  return [...byTeam].flatMap(([crewId, team]) => planTeamDate(team, crewId, date, boundaries, options));
}

/**
 * Inventory blocks for one civil date. Crew-unit contributions are applied in a fixed
 * order (earliest effective start, then id); minutes a crew already contributes
 * on that date are not counted again and are reported as duplicates.
 * Workforce-based contributions are planned per member (see planTeamDate). A crew that
 * supplies both kinds at overlapping times is a supply conflict.
 */
export function planDate(
  contributions: readonly PoolContribution[],
  date: string,
  boundaries: readonly number[],
  options: PlanOptions = {},
): DatePlan {
  const blocks: PlannedBlock[] = [];
  const duplicates: DuplicateContribution[] = [];
  const claimed = new Map<string, Array<MinuteInterval & { commitmentId: string }>>();

  for (const contribution of [...contributions].sort(contributionOrder)) {
    const { supply } = contribution;
    if (isWorkforceContribution(contribution)) continue;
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

  for (const block of planWorkforce(contributions, date, boundaries, options)) {
    const clash = (claimed.get(block.crewId) ?? []).find(
      (other) => other.start < clockMinutes(block.localEndTime) && other.end > clockMinutes(block.localStartTime),
    );
    if (clash) {
      duplicates.push({
        date,
        crewId: block.crewId,
        commitmentId: block.commitmentId,
        overlappingCommitmentId: clash.commitmentId,
        overlapStartTime: formatClockMinutes(Math.max(clash.start, clockMinutes(block.localStartTime))),
        overlapEndTime: formatClockMinutes(Math.min(clash.end, clockMinutes(block.localEndTime))),
      });
    }
    blocks.push(block);
  }

  // Earlier-effective supply still counts each minute once, but the whole crew-date
  // stays unsellable until the overlap is resolved: neither commitment is trusted.
  const conflictedCrews = new Set(duplicates.map((duplicate) => duplicate.crewId));
  for (const block of blocks) {
    if (conflictedCrews.has(block.crewId)) block.supplyConflict = true;
  }

  blocks.sort((left, right) => {
    const [a, b] = [resourceKey(left), resourceKey(right)];
    if (a !== b) return a < b ? -1 : 1;
    return left.localStartTime < right.localStartTime ? -1 : 1;
  });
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
