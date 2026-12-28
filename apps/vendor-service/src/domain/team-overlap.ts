import { clockMinutes, intersectSegments, zonedTimeToUtcMs, type MinuteInterval } from '@api-hub/event-platform';

import type { StaffDdbItem } from '../types/repository.types';
import type { DayOfWeek } from '../types/api-types';
import {
  isMemberOn,
  shiftDate,
  weekdayOf,
  type StaffWorkSchedule,
  type TeamMember,
  type WorkforceSettings,
} from './workforce';

/**
 * OVERLAP ENGINE
 * --------------
 * Compares real instants, not window names: every occurrence of a coverage is expanded to
 * UTC per civil date (overnight windows end on the next day), so different time zones,
 * weekdays and partly overlapping hours are compared correctly. Open-ended coverages are
 * compared over HORIZON_DAYS from the first day both are in effect, which contains every
 * weekday combination, membership change inside the year and DST change.
 */

export const TEAM_CONFLICT = {
  TEAM_COMMUNITY_OVERLAP: 'TEAM_COMMUNITY_OVERLAP',
  STAFF_SCHEDULE_OVERLAP: 'STAFF_SCHEDULE_OVERLAP',
  EQUIPMENT_SCHEDULE_OVERLAP: 'EQUIPMENT_SCHEDULE_OVERLAP',
  INSUFFICIENT_TRAVEL_BUFFER: 'INSUFFICIENT_TRAVEL_BUFFER',
  STAFF_WORKING_HOURS_EXCEEDED: 'STAFF_WORKING_HOURS_EXCEEDED',
  COMMUNITY_NOT_APPROVED: 'COMMUNITY_NOT_APPROVED',
  INSUFFICIENT_WORKFORCE: 'INSUFFICIENT_WORKFORCE',
  COMMITTED_CAPACITY_SHORTFALL: 'COMMITTED_CAPACITY_SHORTFALL',
  OFFERING_NOT_SUPPORTED: 'OFFERING_NOT_SUPPORTED',
} as const;
export type TeamConflictCode = (typeof TEAM_CONFLICT)[keyof typeof TEAM_CONFLICT];

export interface ConflictResource {
  type: 'team' | 'staff' | 'equipment';
  id: string;
}

export interface TeamConflict {
  code: TeamConflictCode;
  message: string;
  teamId: string;
  communityId?: string;
  /** Existing coverage that clashes with the requested one. */
  coverageId?: string;
  conflictingTeamId?: string;
  conflictingCommunityId?: string;
  /** First date the problem occurs, in the requested coverage's time zone. */
  date?: string;
  window?: { startTime: string; endTime: string };
  conflictingWindow?: { startTime: string; endTime: string };
  resources: ConflictResource[];
  requiredMinutes?: number;
  availableMinutes?: number;
}

/** Anything that keeps a team busy: a coverage, or a crew-unit commitment without one. */
export interface TeamOccupancy {
  id: string;
  teamId: string;
  communityId: string;
  timezone: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  /** Local intervals on one civil date. An end past 1440 runs into the next day. */
  intervalsOn(date: string): MinuteInterval[];
  /** Members work as one unit; the crew cannot also supply its members one by one. */
  crewUnit?: boolean;
}

export interface OverlapTeam {
  teamId: string;
  members: readonly TeamMember[];
  equipmentIds?: readonly string[];
}

export interface OverlapState {
  occupancies: readonly TeamOccupancy[];
  teams: ReadonlyMap<string, OverlapTeam>;
  staff: ReadonlyMap<string, Pick<StaffDdbItem, 'status' | 'workSchedule'>>;
  settings: WorkforceSettings;
  /** Dates before today are history and never conflict. */
  today: string;
}

export const HORIZON_DAYS = 371;
const MINUTE_MS = 60_000;
const DAY_MINUTES = 1_440;

export interface CoverageSchedule {
  daysOfWeek: readonly DayOfWeek[];
  startTime: string;
  endTime: string;
}

export function isOvernight(schedule: Pick<CoverageSchedule, 'startTime' | 'endTime'>): boolean {
  return clockMinutes(schedule.endTime) <= clockMinutes(schedule.startTime);
}

/** Weekly coverage hours. The day of an overnight window is the day it starts. */
export function coverageIntervals(schedule: CoverageSchedule): (date: string) => MinuteInterval[] {
  const start = clockMinutes(schedule.startTime);
  const end = clockMinutes(schedule.endTime) + (isOvernight(schedule) ? DAY_MINUTES : 0);
  return (date) => (schedule.daysOfWeek.includes(weekdayOf(date)) ? [{ start, end }] : []);
}

interface Span {
  start: number;
  end: number;
  date: string;
  local: MinuteInterval;
}

/**
 * Instant of a local time. With `timezone` null all compared times share one zone and wall-clock
 * time orders them the same way, which avoids a zone conversion per occurrence.
 */
function instant(date: string, minutes: number, timezone: string | null): number {
  if (timezone === null) return Date.parse(`${date}T00:00:00Z`) + minutes * MINUTE_MS;
  const days = Math.floor(minutes / DAY_MINUTES);
  return zonedTimeToUtcMs(days === 0 ? date : shiftDate(date, days), minutes - days * DAY_MINUTES, timezone);
}

function sharedZone(occupancies: readonly TeamOccupancy[]): boolean {
  return new Set(occupancies.map((item) => item.timezone)).size <= 1;
}

function spansOn(
  occupancy: TeamOccupancy,
  date: string,
  floating: boolean,
  clip?: (date: string) => MinuteInterval[] | null,
): Span[] {
  if (date < occupancy.effectiveFrom || (occupancy.effectiveTo !== null && date > occupancy.effectiveTo)) return [];
  const personal = clip?.(date);
  const intervals = occupancy.intervalsOn(date);
  return (personal ? intersectSegments(intervals, personal) : intervals).map((local) => ({
    start: instant(date, local.start, floating ? null : occupancy.timezone),
    end: instant(date, local.end, floating ? null : occupancy.timezone),
    date,
    local,
  }));
}

/** A person's own hours on a date; null = no schedule recorded, works whenever the team works. */
function personalHours(schedule: StaffWorkSchedule | undefined): (date: string) => MinuteInterval[] | null {
  if (!schedule) return () => null;
  const hours = schedule.workingIntervals.map((item) => ({ start: clockMinutes(item.startTime), end: clockMinutes(item.endTime) }));
  return (date) => {
    // The second day covers the tail of an overnight window.
    const day = schedule.workingDays.includes(weekdayOf(date)) ? hours : [];
    const next = schedule.workingDays.includes(weekdayOf(shiftDate(date, 1)))
      ? hours.map((item) => ({ start: item.start + DAY_MINUTES, end: item.end + DAY_MINUTES }))
      : [];
    return [...day, ...next];
  };
}

function formatClock(minutes: number): string {
  const value = ((minutes % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}

function windowOf(span: Span): { startTime: string; endTime: string } {
  return { startTime: formatClock(span.local.start), endTime: formatClock(span.local.end) };
}

function commonRange(left: TeamOccupancy, right: TeamOccupancy, today: string): { from: string; to: string } | null {
  // One day of padding: a local date can fall on the neighbouring date in another time zone.
  const from = shiftDate([left.effectiveFrom, right.effectiveFrom, today].sort()[2], -1);
  const ends = [left.effectiveTo, right.effectiveTo].filter((value): value is string => value !== null);
  const horizon = shiftDate(from, HORIZON_DAYS);
  const to = ends.length === 0 ? horizon : [horizon, ...ends.map((value) => shiftDate(value, 1))].sort()[0];
  return from > to ? null : { from, to };
}

interface Clash {
  mine: Span;
  theirs: Span;
  overlap: boolean;
}

/** First clash of two occupancies: overlapping time wins over a gap that is too short for travel. */
function firstClash(
  left: TeamOccupancy,
  right: TeamOccupancy,
  input: { today: string; bufferMinutes: number; clip?: (occupancy: TeamOccupancy, date: string) => MinuteInterval[] | null },
): Clash | null {
  const range = commonRange(left, right, input.today);
  if (!range) return null;
  const clipFor = (occupancy: TeamOccupancy) => (input.clip ? (date: string) => input.clip!(occupancy, date) : undefined);
  const floating = sharedZone([left, right]);
  const theirsByDate = new Map<string, Span[]>();
  const theirsOn = (date: string) => {
    let spans = theirsByDate.get(date);
    if (!spans) {
      spans = spansOn(right, date, floating, clipFor(right));
      theirsByDate.set(date, spans);
    }
    return spans;
  };
  let tooClose: Clash | null = null;
  for (let date = range.from; date <= range.to; date = shiftDate(date, 1)) {
    if (date < input.today) continue;
    const mine = spansOn(left, date, floating, clipFor(left));
    if (mine.length === 0) continue;
    const theirs = [shiftDate(date, -1), date, shiftDate(date, 1)].flatMap(theirsOn);
    for (const span of mine) {
      for (const other of theirs) {
        if (span.start < other.end && other.start < span.end) return { mine: span, theirs: other, overlap: true };
        const gap = span.start >= other.end ? span.start - other.end : other.start - span.end;
        if (!tooClose && gap < input.bufferMinutes * MINUTE_MS) tooClose = { mine: span, theirs: other, overlap: false };
      }
    }
  }
  return tooClose;
}

const PRECEDENCE: TeamConflictCode[] = [
  TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP,
  TEAM_CONFLICT.STAFF_SCHEDULE_OVERLAP,
  TEAM_CONFLICT.EQUIPMENT_SCHEDULE_OVERLAP,
  TEAM_CONFLICT.INSUFFICIENT_TRAVEL_BUFFER,
  TEAM_CONFLICT.STAFF_WORKING_HOURS_EXCEEDED,
];

/**
 * Every reason `candidate` cannot be scheduled next to the existing occupancies.
 *
 * - One team, one community: allowed; the windows share the team's capacity. Only a crew-unit
 *   commitment cannot be combined with member-based work at the same time.
 * - One team, two communities: may not overlap and needs the travel buffer in between.
 * - Two teams: independent unless they share a person or exclusive equipment; those cannot be
 *   in two teams at the same time, whatever the community, and need the travel buffer.
 */
export function findOccupancyConflicts(candidate: TeamOccupancy, state: OverlapState): TeamConflict[] {
  const conflicts: TeamConflict[] = [];
  const team = state.teams.get(candidate.teamId);
  for (const other of state.occupancies) {
    if (other.id === candidate.id) continue;
    const base = {
      teamId: candidate.teamId,
      communityId: candidate.communityId,
      coverageId: other.id,
      conflictingTeamId: other.teamId,
      conflictingCommunityId: other.communityId,
    };
    const describe = (clash: Clash) => ({ date: clash.mine.date, window: windowOf(clash.mine), conflictingWindow: windowOf(clash.theirs) });
    const elsewhere = other.communityId !== candidate.communityId;
    const bufferMinutes = elsewhere ? state.settings.travelBufferMinutes : 0;

    if (other.teamId === candidate.teamId) {
      if (!elsewhere && Boolean(other.crewUnit) === Boolean(candidate.crewUnit)) continue;
      const clash = firstClash(candidate, other, { today: state.today, bufferMinutes });
      if (!clash) continue;
      const { date } = clash.mine;
      conflicts.push({
        ...base,
        ...describe(clash),
        code: clash.overlap ? TEAM_CONFLICT.TEAM_COMMUNITY_OVERLAP : TEAM_CONFLICT.INSUFFICIENT_TRAVEL_BUFFER,
        message: !clash.overlap
          ? `The team needs ${bufferMinutes} minutes to travel from community ${other.communityId} on ${date}`
          : elsewhere
            ? `The team already works in community ${other.communityId} at that time on ${date}`
            : `The team is already committed as one crew at that time on ${date}`,
        resources: [{ type: 'team', id: candidate.teamId }],
      });
      continue;
    }

    const otherTeam = state.teams.get(other.teamId);
    if (!team || !otherTeam) continue;
    const sharedStaff = [...new Set(team.members.map((member) => member.staffId))].filter((staffId) =>
      state.staff.get(staffId)?.status === 'ACTIVE' && otherTeam.members.some((member) => member.staffId === staffId));
    for (const staffId of sharedStaff) {
      const hours = personalHours(state.staff.get(staffId)?.workSchedule);
      const clash = firstClash(candidate, other, {
        today: state.today,
        bufferMinutes,
        clip: (occupancy, date) => {
          const owner = occupancy.teamId === candidate.teamId ? team : otherTeam;
          return owner.members.some((member) => member.staffId === staffId && isMemberOn(member, date)) ? hours(date) : [];
        },
      });
      if (!clash) continue;
      conflicts.push({
        ...base,
        ...describe(clash),
        code: clash.overlap ? TEAM_CONFLICT.STAFF_SCHEDULE_OVERLAP : TEAM_CONFLICT.INSUFFICIENT_TRAVEL_BUFFER,
        message: clash.overlap
          ? `A staff member is scheduled with another team at that time on ${clash.mine.date}`
          : `A shared staff member needs ${bufferMinutes} minutes to travel from community ${other.communityId} on ${clash.mine.date}`,
        resources: [{ type: 'staff', id: staffId }],
      });
    }
    for (const equipmentId of (team.equipmentIds ?? []).filter((id) => otherTeam.equipmentIds?.includes(id))) {
      const clash = firstClash(candidate, other, { today: state.today, bufferMinutes });
      if (!clash) continue;
      conflicts.push({
        ...base,
        ...describe(clash),
        code: clash.overlap ? TEAM_CONFLICT.EQUIPMENT_SCHEDULE_OVERLAP : TEAM_CONFLICT.INSUFFICIENT_TRAVEL_BUFFER,
        message: clash.overlap
          ? `Shared equipment is in use by another team at that time on ${clash.mine.date}`
          : `Shared equipment needs ${bufferMinutes} minutes to travel from community ${other.communityId} on ${clash.mine.date}`,
        resources: [{ type: 'equipment', id: equipmentId }],
      });
    }
  }

  const memberIds = [...new Set((team?.members ?? []).map((member) => member.staffId))];
  conflicts.push(...findWorkingHourConflicts(memberIds, { ...state, occupancies: [...state.occupancies.filter((item) => item.id !== candidate.id), candidate] }, candidate));
  return conflicts.sort((left, right) => PRECEDENCE.indexOf(left.code) - PRECEDENCE.indexOf(right.code) || ((left.date ?? '') < (right.date ?? '') ? -1 : 1));
}

function mergedMinutes(spans: readonly Span[]): number {
  const sorted = [...spans].sort((left, right) => left.start - right.start);
  let total = 0;
  let end = Number.NEGATIVE_INFINITY;
  for (const span of sorted) {
    if (span.end <= end) continue;
    total += span.end - Math.max(span.start, end);
    end = span.end;
  }
  return total / MINUTE_MS;
}

/** Monday of the week that contains `date`. */
function weekStart(date: string): string {
  return shiftDate(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
}

/**
 * Daily and weekly limits per person over all teams. Time covered by several coverages at
 * once counts once. With `focus`, only days on which that occupancy adds time are reported.
 */
export function findWorkingHourConflicts(staffIds: readonly string[], state: OverlapState, focus?: TeamOccupancy): TeamConflict[] {
  const conflicts: TeamConflict[] = [];
  for (const staffId of staffIds) {
    const person = state.staff.get(staffId);
    if (!person || person.status !== 'ACTIVE') continue;
    const maxDaily = Math.min(person.workSchedule?.maxDailyMinutes ?? Infinity, state.settings.maxDailyMinutes);
    const maxWeekly = Math.min(person.workSchedule?.maxWeeklyMinutes ?? Infinity, state.settings.maxWeeklyMinutes);
    const hours = personalHours(person.workSchedule);
    const mine = state.occupancies.filter((item) => state.teams.get(item.teamId)?.members.some((member) => member.staffId === staffId));
    if (mine.length === 0) continue;
    const floating = sharedZone(mine);
    const spansFor = (occupancy: TeamOccupancy, date: string) =>
      spansOn(occupancy, date, floating, (day) =>
        state.teams.get(occupancy.teamId)!.members.some((member) => member.staffId === staffId && isMemberOn(member, day)) ? hours(day) : []);
    // Each change of the plan starts a new weekly pattern; six weeks after it cover the pattern.
    const starts = new Set([
      state.today,
      ...mine.map((item) => item.effectiveFrom),
      ...mine.flatMap((item) => state.teams.get(item.teamId)!.members.filter((member) => member.staffId === staffId).map((member) => member.effectiveFrom)),
    ]);
    const weeks = new Set<string>();
    for (const start of starts) {
      if (start < state.today) continue;
      for (let index = 0; index < 6; index += 1) weeks.add(shiftDate(weekStart(start), index * 7));
    }
    let daily: TeamConflict | undefined;
    let weekly: TeamConflict | undefined;
    for (const week of [...weeks].sort()) {
      if (daily && weekly) break;
      const spans: Span[] = [];
      let focusInWeek = !focus;
      for (let index = 0; index < 7; index += 1) {
        const date = shiftDate(week, index);
        if (date < state.today) continue;
        const day = mine.flatMap((item) => spansFor(item, date));
        const focused = !focus || spansFor(focus, date).length > 0;
        focusInWeek ||= focused;
        spans.push(...day);
        const minutes = mergedMinutes(day);
        if (!daily && focused && minutes > maxDaily) {
          daily = {
            code: TEAM_CONFLICT.STAFF_WORKING_HOURS_EXCEEDED,
            message: `A staff member would work ${minutes} minutes on ${date}; the limit is ${maxDaily}`,
            teamId: focus?.teamId ?? mine[0].teamId,
            ...(focus ? { communityId: focus.communityId } : {}),
            date,
            resources: [{ type: 'staff', id: staffId }],
            requiredMinutes: minutes,
            availableMinutes: maxDaily,
          };
        }
      }
      const minutes = mergedMinutes(spans);
      if (!weekly && focusInWeek && minutes > maxWeekly) {
        weekly = {
          code: TEAM_CONFLICT.STAFF_WORKING_HOURS_EXCEEDED,
          message: `A staff member would work ${minutes} minutes in the week of ${week}; the limit is ${maxWeekly}`,
          teamId: focus?.teamId ?? mine[0].teamId,
          ...(focus ? { communityId: focus.communityId } : {}),
          date: week < state.today ? state.today : week,
          resources: [{ type: 'staff', id: staffId }],
          requiredMinutes: minutes,
          availableMinutes: maxWeekly,
        };
      }
    }
    if (daily) conflicts.push(daily);
    if (weekly) conflicts.push(weekly);
  }
  return conflicts;
}

/**
 * Conflicts a membership, schedule or equipment change creates: the affected teams'
 * occupancies are checked against everything else, reporting each pair once.
 */
export function findTeamChangeConflicts(teamIds: readonly string[], state: OverlapState): TeamConflict[] {
  const seen = new Set<string>();
  const conflicts: TeamConflict[] = [];
  for (const occupancy of state.occupancies.filter((item) => teamIds.includes(item.teamId))) {
    for (const conflict of findOccupancyConflicts(occupancy, state)) {
      const pair = conflict.coverageId ? [occupancy.id, conflict.coverageId].sort().join('|') : '';
      const key = `${conflict.code}|${pair}|${conflict.resources.map((item) => item.id).join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      conflicts.push(conflict);
    }
  }
  return conflicts;
}
