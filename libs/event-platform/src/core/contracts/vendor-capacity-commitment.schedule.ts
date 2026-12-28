import type { CommitmentWorkforce, VendorCommitmentSupply } from './vendor-capacity-commitment.events';

/**
 * Canonical interpretation of crew-minute supply terms. Vendor Service (commitment
 * validation and summaries) and Availability Service (inventory generation) both
 * resolve schedules through these functions, so committed and generated minutes
 * cannot drift apart.
 *
 * Inputs are assumed to have passed VendorCommitmentSupplySchema (HH:mm times,
 * same-day intervals, YYYY-MM-DD dates). Times are local wall-clock in `timezone`.
 */

export type CommitmentWeekday = VendorCommitmentSupply['workingDays'][number];

export type CrewScheduleTerms = Pick<
  VendorCommitmentSupply,
  'timezone' | 'workingDays' | 'workingIntervals' | 'breakIntervals'
> & {
  crewSchedules?: VendorCommitmentSupply['crewSchedules'];
  exceptions?: VendorCommitmentSupply['exceptions'];
};

/** Minutes after local midnight, half-open [start, end). */
export interface MinuteInterval {
  start: number;
  end: number;
}

export interface ResolvedCrewDaySchedule {
  crewId: string;
  working: MinuteInterval[];
  breaks: MinuteInterval[];
}

const WEEKDAY_BY_UTC_DAY: readonly CommitmentWeekday[] = [
  'SUNDAY',
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
];

const MINUTE_MS = 60_000;

export function clockMinutes(value: string): number {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export function formatClockMinutes(value: number): string {
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}

function civilDateMs(date: string): number {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

export function weekdayOfCivilDate(date: string): CommitmentWeekday {
  return WEEKDAY_BY_UTC_DAY[new Date(civilDateMs(date)).getUTCDay()];
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

export function isSupportedTimezone(timezone: unknown): timezone is string {
  if (typeof timezone !== 'string' || !timezone.trim()) return false;
  try {
    formatterFor(timezone);
    return true;
  } catch {
    return false;
  }
}

function offsetMs(utcMs: number, timezone: string): number {
  const parts = Object.fromEntries(
    formatterFor(timezone)
      .formatToParts(new Date(utcMs))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  ) as Record<string, number>;
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** UTC instant of a local wall-clock time on a civil date in `timezone`. */
export function zonedTimeToUtcMs(date: string, minutesOfDay: number, timezone: string): number {
  const naive = civilDateMs(date) + minutesOfDay * MINUTE_MS;
  const first = naive - offsetMs(naive, timezone);
  return naive - offsetMs(first, timezone);
}

/** Civil date of `instant` in `timezone`. */
export function civilDateInTimezone(instant: Date, timezone: string): string {
  const parts = Object.fromEntries(
    formatterFor(timezone)
      .formatToParts(instant)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  ) as Record<string, string>;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function toMinuteIntervals(intervals: ReadonlyArray<{ startTime: string; endTime: string }>): MinuteInterval[] {
  return intervals.map((interval) => ({
    start: clockMinutes(interval.startTime),
    end: clockMinutes(interval.endTime),
  }));
}

/**
 * Working and break intervals for each crew on one civil date. Precedence:
 * dated exception for the crew (or for every crew) > crew schedule override >
 * commitment default. An exception with no working intervals closes the date.
 */
export function resolveCrewDaySchedules(
  terms: CrewScheduleTerms,
  crewIds: readonly string[],
  date: string,
): ResolvedCrewDaySchedule[] {
  const weekday = weekdayOfCivilDate(date);
  return crewIds.map((crewId) => {
    const exception = terms.exceptions?.find(
      (item) => item.date === date && (!item.crewIds || item.crewIds.includes(crewId)),
    );
    if (exception) {
      return {
        crewId,
        working: toMinuteIntervals(exception.workingIntervals),
        breaks: toMinuteIntervals(exception.breakIntervals ?? []),
      };
    }
    const override = terms.crewSchedules?.find((item) => item.crewId === crewId);
    const days = override?.workingDays ?? terms.workingDays;
    if (!days.includes(weekday)) {
      return { crewId, working: [], breaks: [] };
    }
    return {
      crewId,
      working: toMinuteIntervals(override?.workingIntervals ?? terms.workingIntervals),
      breaks: toMinuteIntervals(override?.breakIntervals ?? terms.breakIntervals),
    };
  });
}

/** Working time minus breaks, sorted and with touching segments merged. */
export function productiveSegments(schedule: Pick<ResolvedCrewDaySchedule, 'working' | 'breaks'>): MinuteInterval[] {
  const breaks = [...schedule.breaks].sort((a, b) => a.start - b.start);
  const segments: MinuteInterval[] = [];
  for (const working of [...schedule.working].sort((a, b) => a.start - b.start)) {
    let cursor = working.start;
    for (const pause of breaks) {
      if (pause.end <= cursor || pause.start >= working.end) continue;
      if (pause.start > cursor) segments.push({ start: cursor, end: pause.start });
      cursor = Math.max(cursor, pause.end);
    }
    if (cursor < working.end) segments.push({ start: cursor, end: working.end });
  }
  const merged: MinuteInterval[] = [];
  for (const segment of segments) {
    const last = merged[merged.length - 1];
    if (last && segment.start <= last.end) {
      last.end = Math.max(last.end, segment.end);
    } else {
      merged.push({ ...segment });
    }
  }
  return merged;
}

/** Elapsed minutes between two local wall-clock times on a date (DST aware). */
export function elapsedZonedMinutes(date: string, interval: MinuteInterval, timezone: string): number {
  const start = zonedTimeToUtcMs(date, interval.start, timezone);
  const end = zonedTimeToUtcMs(date, interval.end, timezone);
  return Math.max(0, Math.round((end - start) / MINUTE_MS));
}

/** Productive crew minutes for one crew-day: elapsed working time minus elapsed breaks. */
export function productiveCrewDayMinutes(
  schedule: Pick<ResolvedCrewDaySchedule, 'working' | 'breaks'>,
  date: string,
  timezone: string,
): number {
  const sum = (intervals: readonly MinuteInterval[]) =>
    intervals.reduce((total, interval) => total + elapsedZonedMinutes(date, interval, timezone), 0);
  return Math.max(0, sum(schedule.working) - sum(schedule.breaks));
}

export function intersectSegments(left: readonly MinuteInterval[], right: readonly MinuteInterval[]): MinuteInterval[] {
  const result: MinuteInterval[] = [];
  for (const a of left) {
    for (const b of right) {
      const start = Math.max(a.start, b.start);
      const end = Math.min(a.end, b.end);
      if (start < end) result.push({ start, end });
    }
  }
  return result.sort((a, b) => a.start - b.start);
}

/** One worker's productive time for a commitment on one date. */
export interface WorkforceLane {
  memberId: string;
  segments: MinuteInterval[];
  /** Offerings of the commitment this member may deliver. */
  offeringIds: string[];
}

/**
 * Members who can work the commitment on `date`, each with the part of the service
 * window covered by their own schedule. The team's breaks, dated exceptions and working
 * days apply to every member; members without a schedule work the whole window.
 */
export function resolveWorkforceLanes(
  terms: CrewScheduleTerms & Pick<VendorCommitmentSupply, 'supportedOfferingIds'> & { workforce: CommitmentWorkforce },
  date: string,
): WorkforceLane[] {
  const { workforce } = terms;
  const [team] = resolveCrewDaySchedules(terms, [workforce.teamId], date);
  const window = productiveSegments(team);
  if (window.length === 0) return [];
  const weekday = weekdayOfCivilDate(date);
  const lanes = new Map<string, WorkforceLane>();
  for (const member of workforce.members) {
    if (date < member.effectiveFrom || (member.effectiveTo !== null && date > member.effectiveTo)) continue;
    if (member.workingDays && !member.workingDays.includes(weekday)) continue;
    const offeringIds = member.offeringIds
      ? terms.supportedOfferingIds.filter((offeringId) => member.offeringIds?.includes(offeringId))
      : [...terms.supportedOfferingIds];
    if (offeringIds.length === 0) continue;
    const personal = productiveSegments({
      working: member.workingIntervals ? toMinuteIntervals(member.workingIntervals) : window,
      breaks: toMinuteIntervals(member.breakIntervals ?? []),
    });
    const segments = intersectSegments(window, personal);
    // Overlapping membership rows of one person never count twice.
    if (segments.length > 0 && !lanes.has(member.memberId)) lanes.set(member.memberId, { memberId: member.memberId, segments, offeringIds });
  }
  return [...lanes.values()].sort((a, b) => (a.memberId < b.memberId ? -1 : 1));
}
