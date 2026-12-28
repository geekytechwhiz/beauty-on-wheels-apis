import { createHash } from 'crypto';

import {
  OPEN_ENDED_SUPPLY_DATE,
  WORKFORCE_BASED_CAPACITY,
  isSupportedCommitmentTimezone,
  productiveCrewDayMinutes,
  resolveCrewDaySchedules,
  resolveWorkforceLanes,
  zonedTimeToUtcMs as sharedZonedTimeToUtcMs,
  type CommitmentWorkforce,
} from '@api-hub/event-platform';
import { ConflictError, ValidationError } from '@api-hub/utils';

import { DayOfWeek } from '../types/api-types';
import { isCatalogId } from './catalog-mapping';

/**
 * CREW-MINUTE OPERATIONAL SUPPLY (commitment schemaVersion 2)
 * -----------------------------------------------------------
 * A crew is one capacity resource: its members work together, so productive
 * supply is counted once per crew, never per crew member.
 *
 * productive crew minutes (crew, date) =
 *   elapsed(working intervals) − elapsed(break intervals)
 *
 * Elapsed time is measured between zoned instants in the commitment timezone,
 * so a DST transition inside a working interval is counted correctly.
 * Committed supply = Σ over crews and served dates. It is operational supply,
 * not a sellable balance: holds, sales and allocations belong to Availability.
 */

export const CAPACITY_UNIT = {
  CREW_MINUTES: 'crewMinutes',
} as const;

export type CapacityUnit = (typeof CAPACITY_UNIT)[keyof typeof CAPACITY_UNIT];

/** Absent on a commitment row = 1 (legacy slot-units). */
export const COMMITMENT_SCHEMA_VERSION = {
  LEGACY_SLOT_UNITS: 1,
  CREW_MINUTES: 2,
} as const;

/** Keeps the accept transaction (9 fixed items + one crew check per crew) under 25 items. */
export const MAX_COMMITMENT_CREWS = 10;
export const MAX_DAILY_INTERVALS = 6;
export const MAX_BREAK_INTERVALS = 6;
export const MAX_CAPACITY_EXCEPTIONS = 60;
export const MAX_SUPPORTED_OFFERINGS = 20;
export const MAX_OPERATIONAL_BUFFER_PERCENT = 50;

export const CAPACITY_CHANGE_KIND = {
  CREWS_ADDED: 'crewsAdded',
  CREWS_REMOVED: 'crewsRemoved',
  HOURS_INCREASED: 'hoursIncreased',
  HOURS_REDUCED: 'hoursReduced',
  WORKING_DAYS_CHANGED: 'workingDaysChanged',
  VALIDITY_EXTENDED: 'validityExtended',
  VALIDITY_SHORTENED: 'validityShortened',
  OFFERINGS_ADDED: 'offeringsAdded',
  OFFERINGS_REMOVED: 'offeringsRemoved',
  EXCEPTIONS_CHANGED: 'exceptionsChanged',
  BUFFER_CHANGED: 'bufferChanged',
  QUANTITY_CHANGED: 'quantityChanged',
  /** Members, their schedules or skills changed on the team behind the commitment. */
  WORKFORCE_CHANGED: 'workforceChanged',
  SALES_STATE_CHANGED: 'salesStateChanged',
  CANCELLED: 'cancelled',
} as const;

export type CapacityChangeKind = (typeof CAPACITY_CHANGE_KIND)[keyof typeof CAPACITY_CHANGE_KIND];

const CHANGE_KIND_ORDER: readonly CapacityChangeKind[] = Object.values(CAPACITY_CHANGE_KIND);

export const WEEKDAY_ORDER: readonly DayOfWeek[] = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
];

/** Index = Date#getUTCDay(). */
const WEEKDAY_BY_UTC_DAY: readonly DayOfWeek[] = [
  'SUNDAY',
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
];

/** Local wall-clock HH:mm interval, half-open [startTime, endTime). Overnight is unsupported. */
export interface TimeInterval {
  startTime: string;
  endTime: string;
}

/** Replaces the commitment default schedule for one crew. Omitted fields inherit the default. */
export interface CrewScheduleOverride {
  crewId: string;
  workingDays?: DayOfWeek[];
  workingIntervals?: TimeInterval[];
  breakIntervals?: TimeInterval[];
}

/**
 * Dated exception (holiday, reduced hours). An empty `workingIntervals` closes the date.
 * Omitted `crewIds` = every crew on the commitment.
 */
export interface CapacityException {
  date: string;
  workingIntervals: TimeInterval[];
  breakIntervals?: TimeInterval[];
  crewIds?: string[];
  note?: string;
}

/**
 * Operational terms of a crew-minute commitment. Shared by the proposal
 * (crewIds optional until the vendor confirms) and the commitment (crewIds required).
 */
export interface CrewCapacityTerms {
  capacityUnit: CapacityUnit;
  timezone: string;
  workingDays: DayOfWeek[];
  workingIntervals: TimeInterval[];
  breakIntervals: TimeInterval[];
  /** Catalog package offerings that may draw on this supply. Includes the primary scope offering. */
  supportedOfferingIds: string[];
  /** Advisory only; Availability owns the authoritative sellable balance. */
  operationalBufferPercent: number;
  crewIds?: string[];
  /** Number of crews the platform asks for. When crewIds are set the two must agree. */
  crewCount?: number;
  crewSchedules?: CrewScheduleOverride[];
  exceptions?: CapacityException[];
  /** Present = the members of one team are independent workers; the validity may be open-ended. */
  capacityMode?: typeof WORKFORCE_BASED_CAPACITY;
  /** Catalog visit window the hours were taken from. Informational: the hours decide. */
  visitWindowId?: string;
  /** Time and people one visit needs, taken from Service Catalog when the proposal was made. */
  workload?: { visitDurationMinutes: number; requiredWorkers: number };
  /** Commitments only: the coverage used and the team's members with their own hours. */
  workforce?: CommitmentWorkforce;
}

export function isWorkforceBased(terms: Pick<CrewCapacityTerms, 'capacityMode'> | null | undefined): boolean {
  return terms?.capacityMode === WORKFORCE_BASED_CAPACITY;
}

export interface CommittedCapacitySummary {
  capacityUnit: CapacityUnit;
  crewCount: number;
  /** Nominal productive crew minutes per weekday, all crews, before dated exceptions. */
  productiveCrewMinutesByDay: Partial<Record<DayOfWeek, number>>;
  /** Highest nominal weekday total. */
  peakDailyProductiveCrewMinutes: number;
  /** Exact total over the effective range: exceptions and DST applied. */
  totalProductiveCrewMinutes: number;
  /** Dates in the effective range with at least one productive crew minute. */
  serviceDayCount: number;
  operationalBufferPercent: number;
  /** floor(total × (100 − buffer) / 100). Advisory; not a sales balance. */
  advisorySellableCrewMinutes: number;
}

export interface EffectiveRange {
  effectiveFrom: string;
  effectiveTo: string;
}

interface IntervalMinutes {
  start: number;
  end: number;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_MS = 86_400_000;

function invalid(code: string, field: string, message: string): ValidationError {
  return new ValidationError(message, [{ code, field, message }]);
}

function toMinutes(value: string, field: string): number {
  if (typeof value !== 'string' || !TIME.test(value)) {
    throw invalid('INVALID_TIME', field, `${field} must be HH:mm (00:00-23:59)`);
  }
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

function parseCivilDate(value: string, field: string): number {
  if (typeof value !== 'string' || !DATE.test(value)) {
    throw invalid('INVALID_DATE', field, `${field} must be YYYY-MM-DD`);
  }
  const [year, month, day] = value.split('-').map(Number);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    throw invalid('INVALID_DATE', field, `${field} is not a calendar date`);
  }
  return ms;
}

function civilDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function weekdayOf(date: string): DayOfWeek {
  return WEEKDAY_BY_UTC_DAY[new Date(parseCivilDate(date, 'date')).getUTCDay()];
}

export function eachDate(from: string, to: string): string[] {
  const start = parseCivilDate(from, 'effectiveFrom');
  const end = parseCivilDate(to, 'effectiveTo');
  const dates: string[] = [];
  for (let ms = start; ms <= end; ms += DAY_MS) {
    dates.push(civilDate(ms));
  }
  return dates;
}

function addDays(date: string, days: number): string {
  return civilDate(parseCivilDate(date, 'date') + days * DAY_MS);
}

// ---------------------------------------------------------------------------
// Timezone (shared with Availability through the supply contract library)
// ---------------------------------------------------------------------------

export function isSupportedTimezone(timezone: unknown): timezone is string {
  return isSupportedCommitmentTimezone(timezone);
}

/** UTC instant of a local wall-clock time on a civil date in `timezone`. */
export function zonedTimeToUtcMs(date: string, minutesOfDay: number, timezone: string): number {
  parseCivilDate(date, 'date');
  return sharedZonedTimeToUtcMs(date, minutesOfDay, timezone);
}

// ---------------------------------------------------------------------------
// Interval validation
// ---------------------------------------------------------------------------

function normalizeIntervals(
  intervals: readonly TimeInterval[] | undefined,
  field: string,
  max: number,
): { intervals: TimeInterval[]; minutes: IntervalMinutes[] } {
  if (!Array.isArray(intervals)) {
    throw invalid('INVALID_INTERVALS', field, `${field} must be an array`);
  }
  if (intervals.length > max) {
    throw invalid('TOO_MANY_INTERVALS', field, `${field} allows at most ${max} intervals`);
  }
  const parsed = intervals.map((interval, index) => {
    const start = toMinutes(interval?.startTime, `${field}[${index}].startTime`);
    const end = toMinutes(interval?.endTime, `${field}[${index}].endTime`);
    if (end === start) {
      throw invalid('EMPTY_INTERVAL', `${field}[${index}]`, `${field}[${index}] has no duration`);
    }
    if (end < start) {
      throw invalid(
        'OVERNIGHT_INTERVAL_UNSUPPORTED',
        `${field}[${index}]`,
        `${field}[${index}] ends before it starts; overnight intervals are not supported`,
      );
    }
    return { interval: { startTime: interval.startTime, endTime: interval.endTime }, start, end };
  }).sort((a, b) => a.start - b.start);
  for (let index = 1; index < parsed.length; index += 1) {
    if (parsed[index].start < parsed[index - 1].end) {
      throw invalid(
        field.toLowerCase().includes('break') ? 'OVERLAPPING_BREAKS' : 'OVERLAPPING_WORKING_INTERVALS',
        field,
        `${field} ${parsed[index - 1].interval.startTime}-${parsed[index - 1].interval.endTime}`
          + ` overlaps ${parsed[index].interval.startTime}-${parsed[index].interval.endTime}`,
      );
    }
  }
  return {
    intervals: parsed.map((item) => item.interval),
    minutes: parsed.map(({ start, end }) => ({ start, end })),
  };
}

function assertBreaksInsideWorking(
  breaks: readonly IntervalMinutes[],
  working: readonly IntervalMinutes[],
  field: string,
): void {
  for (const item of breaks) {
    const host = working.find((interval) => item.start >= interval.start && item.end <= interval.end);
    if (!host) {
      throw invalid(
        'BREAK_OUTSIDE_WORKING_HOURS',
        field,
        `${field} must fall entirely inside one working interval`,
      );
    }
  }
}

function wallMinutes(intervals: readonly IntervalMinutes[]): number {
  return intervals.reduce((total, item) => total + (item.end - item.start), 0);
}

function normalizeDays(days: readonly DayOfWeek[] | undefined, field: string): DayOfWeek[] {
  if (!Array.isArray(days) || days.length === 0) {
    throw invalid('WORKING_DAYS_REQUIRED', field, `${field} must list at least one day`);
  }
  for (const day of days) {
    if (!WEEKDAY_ORDER.includes(day)) {
      throw invalid('INVALID_WORKING_DAY', field, `${field} contains an unknown day: ${String(day)}`);
    }
  }
  if (new Set(days).size !== days.length) {
    throw invalid('DUPLICATE_WORKING_DAY', field, `${field} lists a day more than once`);
  }
  return WEEKDAY_ORDER.filter((day) => days.includes(day));
}

function normalizeIdList(
  values: readonly string[] | undefined,
  field: string,
  max: number,
  duplicateCode: string,
): string[] {
  if (!Array.isArray(values)) {
    throw invalid('INVALID_ID_LIST', field, `${field} must be an array`);
  }
  const ids = values.map((value) => (typeof value === 'string' ? value.trim() : ''));
  if (ids.some((id) => !id || !isCatalogId(id))) {
    throw invalid('INVALID_ID', field, `${field} contains an invalid id`);
  }
  if (new Set(ids).size !== ids.length) {
    throw invalid(duplicateCode, field, `${field} lists the same id more than once`);
  }
  if (ids.length > max) {
    throw invalid('TOO_MANY_IDS', field, `${field} allows at most ${max} ids`);
  }
  return ids;
}

/** Days of an open-ended range used for totals and pattern checks. */
export const OPEN_ENDED_HORIZON_DAYS = 366;

/** A range that can be iterated: open-ended validity is cut after OPEN_ENDED_HORIZON_DAYS. */
export function boundedRange(range: EffectiveRange): EffectiveRange {
  return range.effectiveTo === OPEN_ENDED_SUPPLY_DATE
    ? { ...range, effectiveTo: addDays(range.effectiveFrom, OPEN_ENDED_HORIZON_DAYS - 1) }
    : range;
}

export function validateEffectiveRange(range: EffectiveRange, maxDays = 366): EffectiveRange {
  const from = parseCivilDate(range.effectiveFrom, 'effectiveFrom');
  const to = parseCivilDate(range.effectiveTo, 'effectiveTo');
  if (to < from) {
    throw invalid('INVALID_EFFECTIVE_RANGE', 'effectiveTo', 'effectiveTo must not be before effectiveFrom');
  }
  if ((to - from) / DAY_MS + 1 > maxDays) {
    throw invalid('INVALID_EFFECTIVE_RANGE', 'effectiveTo', `Effective range cannot exceed ${maxDays} days`);
  }
  return { effectiveFrom: range.effectiveFrom, effectiveTo: range.effectiveTo };
}

/**
 * Cross-field validation and normalization of crew-minute terms.
 * `requireCrews` is true for commitments (crews are assigned resources).
 */
export function validateCrewCapacityTerms(
  terms: CrewCapacityTerms,
  range: EffectiveRange,
  options: { requireCrews: boolean },
): CrewCapacityTerms {
  const workforceBased = isWorkforceBased(terms);
  if (workforceBased && range.effectiveTo === OPEN_ENDED_SUPPLY_DATE) {
    parseCivilDate(range.effectiveFrom, 'effectiveFrom');
  } else {
    validateEffectiveRange(range);
  }
  if (terms.capacityUnit !== CAPACITY_UNIT.CREW_MINUTES) {
    throw invalid('UNSUPPORTED_CAPACITY_UNIT', 'capacityUnit', `capacityUnit must be ${CAPACITY_UNIT.CREW_MINUTES}`);
  }
  if (!isSupportedTimezone(terms.timezone)) {
    throw invalid('UNSUPPORTED_TIMEZONE', 'timezone', 'timezone must be a supported IANA zone such as Asia/Kolkata');
  }
  const workingDays = normalizeDays(terms.workingDays, 'workingDays');
  const working = normalizeIntervals(terms.workingIntervals, 'workingIntervals', MAX_DAILY_INTERVALS);
  if (working.intervals.length === 0) {
    throw invalid('WORKING_INTERVALS_REQUIRED', 'workingIntervals', 'At least one working interval is required');
  }
  if (workforceBased && working.intervals.length !== 1) {
    throw invalid('SINGLE_WINDOW_REQUIRED', 'workingIntervals', 'A workforce-based commitment covers exactly one service window');
  }
  if (workforceBased && (terms.crewSchedules?.length || (terms.crewIds?.length ?? 1) !== 1 || (terms.crewCount ?? 1) !== 1)) {
    throw invalid('SINGLE_TEAM_REQUIRED', 'crewIds', 'A workforce-based commitment is delivered by exactly one team without schedule overrides');
  }
  const breaks = normalizeIntervals(terms.breakIntervals ?? [], 'breakIntervals', MAX_BREAK_INTERVALS);
  assertBreaksInsideWorking(breaks.minutes, working.minutes, 'breakIntervals');
  if (wallMinutes(working.minutes) - wallMinutes(breaks.minutes) <= 0) {
    throw invalid('NO_PRODUCTIVE_CAPACITY', 'breakIntervals', 'Breaks leave no productive working time');
  }

  const supportedOfferingIds = normalizeIdList(
    terms.supportedOfferingIds,
    'supportedOfferingIds',
    MAX_SUPPORTED_OFFERINGS,
    'DUPLICATE_OFFERING',
  );
  if (supportedOfferingIds.length === 0) {
    throw invalid('OFFERINGS_REQUIRED', 'supportedOfferingIds', 'At least one supported offering is required');
  }

  const buffer = terms.operationalBufferPercent;
  if (!Number.isInteger(buffer) || buffer < 0 || buffer > MAX_OPERATIONAL_BUFFER_PERCENT) {
    throw invalid(
      'INVALID_OPERATIONAL_BUFFER',
      'operationalBufferPercent',
      `operationalBufferPercent must be an integer from 0 to ${MAX_OPERATIONAL_BUFFER_PERCENT}`,
    );
  }

  const crewIds = terms.crewIds === undefined
    ? undefined
    : normalizeIdList(terms.crewIds, 'crewIds', MAX_COMMITMENT_CREWS, 'DUPLICATE_CREW_ASSIGNMENT');
  if (options.requireCrews && (!crewIds || crewIds.length === 0)) {
    throw invalid('CREW_ASSIGNMENT_REQUIRED', 'crewIds', 'Assign at least one crew to the commitment');
  }
  if (terms.crewCount !== undefined) {
    if (!Number.isInteger(terms.crewCount) || terms.crewCount < 1 || terms.crewCount > MAX_COMMITMENT_CREWS) {
      throw invalid('INVALID_CREW_COUNT', 'crewCount', `crewCount must be an integer from 1 to ${MAX_COMMITMENT_CREWS}`);
    }
    if (crewIds && crewIds.length > 0 && crewIds.length !== terms.crewCount) {
      throw invalid(
        'CREW_COUNT_MISMATCH',
        'crewIds',
        `The proposal asks for ${terms.crewCount} crew(s) but ${crewIds.length} were assigned`,
      );
    }
  }

  const crewSchedules = normalizeCrewSchedules(terms.crewSchedules, crewIds, {
    workingDays,
    working: working.minutes,
    breaks: breaks.minutes,
  });
  const exceptions = normalizeExceptions(terms.exceptions, crewIds, range);

  const normalized: CrewCapacityTerms = {
    capacityUnit: CAPACITY_UNIT.CREW_MINUTES,
    timezone: terms.timezone,
    workingDays,
    workingIntervals: working.intervals,
    breakIntervals: breaks.intervals,
    supportedOfferingIds,
    operationalBufferPercent: buffer,
    ...(crewIds ? { crewIds } : {}),
    ...(terms.crewCount !== undefined ? { crewCount: terms.crewCount } : {}),
    ...(crewSchedules.length > 0 ? { crewSchedules } : {}),
    ...(exceptions.length > 0 ? { exceptions } : {}),
    ...(terms.capacityMode ? { capacityMode: terms.capacityMode } : {}),
    ...(terms.visitWindowId ? { visitWindowId: terms.visitWindowId } : {}),
    ...(terms.workload ? { workload: terms.workload } : {}),
    ...(terms.workforce ? { workforce: terms.workforce } : {}),
  };

  const iterable = boundedRange(range);
  const servesAnyDate = eachDate(iterable.effectiveFrom, iterable.effectiveTo)
    .some((date) => schedulesForDate(normalized, date).some((schedule) => schedule.working.length > 0));
  if (!servesAnyDate) {
    throw invalid(
      'NO_PRODUCTIVE_CAPACITY',
      'workingDays',
      'The schedule produces no productive crew minutes in the effective range',
    );
  }
  return normalized;
}

function normalizeCrewSchedules(
  overrides: readonly CrewScheduleOverride[] | undefined,
  crewIds: readonly string[] | undefined,
  defaults: { workingDays: DayOfWeek[]; working: IntervalMinutes[]; breaks: IntervalMinutes[] },
): CrewScheduleOverride[] {
  if (overrides === undefined || overrides.length === 0) return [];
  if (!crewIds || crewIds.length === 0) {
    throw invalid('CREW_SCHEDULE_WITHOUT_CREWS', 'crewSchedules', 'crewSchedules require crewIds');
  }
  const seen = new Set<string>();
  return overrides.map((override, index) => {
    const field = `crewSchedules[${index}]`;
    const crewId = override?.crewId?.trim();
    if (!crewId || !crewIds.includes(crewId)) {
      throw invalid('CREW_SCHEDULE_UNKNOWN_CREW', `${field}.crewId`, `${field}.crewId must be one of crewIds`);
    }
    if (seen.has(crewId)) {
      throw invalid('DUPLICATE_CREW_SCHEDULE', `${field}.crewId`, `Crew ${crewId} has more than one schedule override`);
    }
    seen.add(crewId);
    const workingDays = override.workingDays
      ? normalizeDays(override.workingDays, `${field}.workingDays`)
      : undefined;
    const working = override.workingIntervals
      ? normalizeIntervals(override.workingIntervals, `${field}.workingIntervals`, MAX_DAILY_INTERVALS)
      : undefined;
    if (working && working.intervals.length === 0) {
      throw invalid('WORKING_INTERVALS_REQUIRED', `${field}.workingIntervals`, 'At least one working interval is required');
    }
    const breaks = override.breakIntervals
      ? normalizeIntervals(override.breakIntervals, `${field}.breakIntervals`, MAX_BREAK_INTERVALS)
      : undefined;
    const effectiveWorking = working?.minutes ?? defaults.working;
    const effectiveBreaks = breaks?.minutes ?? defaults.breaks;
    assertBreaksInsideWorking(effectiveBreaks, effectiveWorking, `${field}.breakIntervals`);
    if (wallMinutes(effectiveWorking) - wallMinutes(effectiveBreaks) <= 0) {
      throw invalid('NO_PRODUCTIVE_CAPACITY', field, `Crew ${crewId} has no productive working time`);
    }
    return {
      crewId,
      ...(workingDays ? { workingDays } : {}),
      ...(working ? { workingIntervals: working.intervals } : {}),
      ...(breaks ? { breakIntervals: breaks.intervals } : {}),
    };
  }).sort((a, b) => a.crewId.localeCompare(b.crewId));
}

function normalizeExceptions(
  exceptions: readonly CapacityException[] | undefined,
  crewIds: readonly string[] | undefined,
  range: EffectiveRange,
): CapacityException[] {
  if (exceptions === undefined || exceptions.length === 0) return [];
  if (exceptions.length > MAX_CAPACITY_EXCEPTIONS) {
    throw invalid('TOO_MANY_EXCEPTIONS', 'exceptions', `At most ${MAX_CAPACITY_EXCEPTIONS} exceptions are allowed`);
  }
  /** date -> crew scopes already claimed; null = every crew. */
  const claimed = new Map<string, Array<string[] | null>>();
  return exceptions.map((exception, index) => {
    const field = `exceptions[${index}]`;
    parseCivilDate(exception?.date, `${field}.date`);
    if (exception.date < range.effectiveFrom || exception.date > range.effectiveTo) {
      throw invalid('EXCEPTION_OUTSIDE_RANGE', `${field}.date`, `${field}.date is outside the effective range`);
    }
    const scoped = exception.crewIds === undefined
      ? undefined
      : normalizeIdList(exception.crewIds, `${field}.crewIds`, MAX_COMMITMENT_CREWS, 'DUPLICATE_CREW_ASSIGNMENT');
    if (scoped && scoped.some((crewId) => !crewIds?.includes(crewId))) {
      throw invalid('EXCEPTION_UNKNOWN_CREW', `${field}.crewIds`, `${field}.crewIds must be assigned crews`);
    }
    const scopes = claimed.get(exception.date) ?? [];
    const clashes = scopes.some((other) =>
      other === null || !scoped || other.some((crewId) => scoped.includes(crewId)));
    if (clashes) {
      throw invalid('DUPLICATE_EXCEPTION', `${field}.date`, `More than one exception applies to ${exception.date}`);
    }
    claimed.set(exception.date, [...scopes, scoped ?? null]);
    const working = normalizeIntervals(exception.workingIntervals ?? [], `${field}.workingIntervals`, MAX_DAILY_INTERVALS);
    const breaks = normalizeIntervals(exception.breakIntervals ?? [], `${field}.breakIntervals`, MAX_BREAK_INTERVALS);
    assertBreaksInsideWorking(breaks.minutes, working.minutes, `${field}.breakIntervals`);
    const note = exception.note?.trim();
    return {
      date: exception.date,
      workingIntervals: working.intervals,
      ...(breaks.intervals.length > 0 ? { breakIntervals: breaks.intervals } : {}),
      ...(scoped ? { crewIds: scoped } : {}),
      ...(note ? { note } : {}),
    };
  }).sort((a, b) => a.date.localeCompare(b.date));
}

// ---------------------------------------------------------------------------
// Schedule resolution and calculation
// ---------------------------------------------------------------------------

export interface CrewDaySchedule {
  crewId: string;
  working: IntervalMinutes[];
  breaks: IntervalMinutes[];
}

function intervalsToMinutes(intervals: readonly TimeInterval[]): IntervalMinutes[] {
  return intervals.map((interval) => ({
    start: toMinutes(interval.startTime, 'startTime'),
    end: toMinutes(interval.endTime, 'endTime'),
  }));
}

/** Crew ids used for calculation. Proposals without crews calculate `crewCount` anonymous crews. */
function calculationCrewIds(terms: CrewCapacityTerms): string[] {
  if (terms.crewIds && terms.crewIds.length > 0) return terms.crewIds;
  const count = terms.crewCount ?? 1;
  return Array.from({ length: count }, (_, index) => `#${index + 1}`);
}

/** Resolved working and break intervals for every crew on one civil date. */
export function schedulesForDate(terms: CrewCapacityTerms, date: string): CrewDaySchedule[] {
  parseCivilDate(date, 'date');
  return resolveCrewDaySchedules(terms, calculationCrewIds(terms), date);
}

/** Productive crew minutes for one crew-day: elapsed working time minus elapsed breaks. */
export function productiveMinutesForCrewDay(
  schedule: CrewDaySchedule,
  date: string,
  timezone: string,
): number {
  return productiveCrewDayMinutes(schedule, date, timezone);
}

/** Productive crew minutes per crew for one date (DST and exceptions applied). */
export function productiveMinutesByCrewForDate(
  terms: CrewCapacityTerms,
  date: string,
): Map<string, number> {
  return new Map(
    schedulesForDate(terms, date).map((schedule) => [
      schedule.crewId,
      productiveMinutesForCrewDay(schedule, date, terms.timezone),
    ]),
  );
}

function nominalMinutesByDay(terms: CrewCapacityTerms): Partial<Record<DayOfWeek, number>> {
  const byDay: Partial<Record<DayOfWeek, number>> = {};
  for (const day of WEEKDAY_ORDER) {
    let total = 0;
    for (const crewId of calculationCrewIds(terms)) {
      const override = terms.crewSchedules?.find((item) => item.crewId === crewId);
      const days = override?.workingDays ?? terms.workingDays;
      if (!days.includes(day)) continue;
      const working = intervalsToMinutes(override?.workingIntervals ?? terms.workingIntervals);
      const breaks = intervalsToMinutes(override?.breakIntervals ?? terms.breakIntervals);
      total += Math.max(0, wallMinutes(working) - wallMinutes(breaks));
    }
    if (total > 0) byDay[day] = total;
  }
  return byDay;
}

/**
 * Committed operational supply in integer minutes: crew minutes, or worker minutes of every
 * member for workforce-based terms. Open-ended validity is totalled over the first
 * OPEN_ENDED_HORIZON_DAYS.
 */
export function calculateCommittedCapacity(
  terms: CrewCapacityTerms,
  range: EffectiveRange,
): CommittedCapacitySummary {
  const crewIds = calculationCrewIds(terms);
  const { workforce } = terms;
  const peakByDay: Partial<Record<DayOfWeek, number>> = {};
  let total = 0;
  let serviceDayCount = 0;
  const iterable = boundedRange(range);
  for (const date of eachDate(iterable.effectiveFrom, iterable.effectiveTo)) {
    let day = 0;
    if (workforce) {
      for (const lane of resolveWorkforceLanes({ ...terms, workforce }, date)) {
        day += wallMinutes(lane.segments);
      }
      const weekday = weekdayOf(date);
      if (day > (peakByDay[weekday] ?? 0)) peakByDay[weekday] = day;
    } else {
      for (const minutes of productiveMinutesByCrewForDate(terms, date).values()) {
        day += minutes;
      }
    }
    total += day;
    if (day > 0) serviceDayCount += 1;
  }
  const productiveCrewMinutesByDay = workforce ? peakByDay : nominalMinutesByDay(terms);
  const buffer = terms.operationalBufferPercent;
  return {
    capacityUnit: CAPACITY_UNIT.CREW_MINUTES,
    crewCount: crewIds.length,
    productiveCrewMinutesByDay,
    peakDailyProductiveCrewMinutes: Math.max(0, ...Object.values(productiveCrewMinutesByDay)),
    totalProductiveCrewMinutes: total,
    serviceDayCount,
    operationalBufferPercent: buffer,
    advisorySellableCrewMinutes: Math.floor((total * (100 - buffer)) / 100),
  };
}

/**
 * Illustrative service throughput. `serviceDurationMinutes` must come from the
 * Service Catalog offering; Vendor Service never assumes a duration.
 */
export function illustrativeServiceThroughput(
  productiveCrewMinutes: number,
  serviceDurationMinutes: number,
): number {
  if (!Number.isInteger(serviceDurationMinutes) || serviceDurationMinutes < 1) {
    throw invalid('INVALID_SERVICE_DURATION', 'serviceDurationMinutes', 'serviceDurationMinutes must be a positive integer');
  }
  if (!Number.isInteger(productiveCrewMinutes) || productiveCrewMinutes < 0) {
    throw invalid('INVALID_PRODUCTIVE_MINUTES', 'productiveCrewMinutes', 'productiveCrewMinutes must be a non-negative integer');
  }
  return Math.floor(productiveCrewMinutes / serviceDurationMinutes);
}

// ---------------------------------------------------------------------------
// Legacy compatibility
// ---------------------------------------------------------------------------

/**
 * Legacy `serviceWindow.dailyWindow` / `daysOfWeek` implied by crew-minute terms:
 * the envelope of every crew's default and override working intervals, and the
 * union of working days. Legacy consumers keep reading these fields.
 */
export function legacyDailyEnvelope(terms: CrewCapacityTerms): {
  dailyWindow: TimeInterval;
  daysOfWeek: DayOfWeek[];
} {
  const intervalSets = [terms.workingIntervals, ...(terms.crewSchedules ?? []).map((item) => item.workingIntervals ?? [])];
  const minutes = intervalSets.flatMap((intervals) => intervalsToMinutes(intervals));
  const start = Math.min(...minutes.map((item) => item.start));
  const end = Math.max(...minutes.map((item) => item.end));
  const days = new Set<DayOfWeek>(terms.workingDays);
  for (const override of terms.crewSchedules ?? []) {
    for (const day of override.workingDays ?? []) days.add(day);
  }
  const format = (value: number) => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
  return {
    dailyWindow: { startTime: format(start), endTime: format(end) },
    daysOfWeek: WEEKDAY_ORDER.filter((day) => days.has(day)),
  };
}

// ---------------------------------------------------------------------------
// Resource pool identity
// ---------------------------------------------------------------------------

/**
 * Deterministic pool identity for the crews first committed to a community.
 * Stored on the commitment at activation and never recomputed, so later crew
 * changes keep the same pool reference. A renewal with the same crews in the
 * same community resolves to the same pool.
 */
export function capacityPoolIdFor(input: {
  vendorId: string;
  communityId: string;
  crewIds: readonly string[];
}): string {
  const crews = [...new Set(input.crewIds)].sort().join(',');
  const digest = createHash('sha256')
    .update(`capacityPool|${input.vendorId}|${input.communityId}|${crews}`)
    .digest('hex');
  return `pool_${digest.slice(0, 24)}`;
}

// ---------------------------------------------------------------------------
// Crew overlap
// ---------------------------------------------------------------------------

export interface CrewOccupancy {
  commitmentId: string;
  communityId: string;
  effectiveFrom: string;
  effectiveTo: string;
  terms: CrewCapacityTerms;
}

export interface CrewAssignmentConflict {
  crewId: string;
  conflictingCommitmentId: string;
  conflictingCommunityId: string;
  /** Civil date in the candidate commitment's timezone. */
  date: string;
}

function utcRangesForCrew(
  occupancy: CrewOccupancy,
  crewId: string,
  date: string,
): Array<[number, number]> {
  if (date < occupancy.effectiveFrom || date > occupancy.effectiveTo) return [];
  const schedule = schedulesForDate(occupancy.terms, date).find((item) => item.crewId === crewId);
  if (!schedule) return [];
  return schedule.working.map((interval) => [
    zonedTimeToUtcMs(date, interval.start, occupancy.terms.timezone),
    zonedTimeToUtcMs(date, interval.end, occupancy.terms.timezone),
  ]);
}

/**
 * Crew-level overlap between a candidate and existing holding commitments.
 * Two assignments of one crew conflict when any working interval instants
 * intersect on any date (exceptions applied). Gross working time is compared:
 * a crew on a break in one community is not free for another.
 */
export function findCrewAssignmentConflicts(
  candidate: CrewOccupancy,
  existing: readonly CrewOccupancy[],
): CrewAssignmentConflict[] {
  const crews = candidate.terms.crewIds ?? [];
  const conflicts: CrewAssignmentConflict[] = [];
  for (const other of existing) {
    if (other.commitmentId === candidate.commitmentId) continue;
    const shared = crews.filter((crewId) => other.terms.crewIds?.includes(crewId));
    if (shared.length === 0) continue;
    const from = candidate.effectiveFrom > other.effectiveFrom ? candidate.effectiveFrom : other.effectiveFrom;
    const to = boundedRange({
      effectiveFrom: from,
      effectiveTo: candidate.effectiveTo < other.effectiveTo ? candidate.effectiveTo : other.effectiveTo,
    }).effectiveTo;
    // Pad one day: different timezones can map one local date onto adjacent UTC dates.
    const paddedFrom = addDays(from, -1);
    const paddedTo = addDays(to, 1);
    if (paddedFrom > paddedTo) continue;
    for (const crewId of shared) {
      const dates = eachDate(paddedFrom, paddedTo);
      const found = dates.find((date) => {
        const mine = utcRangesForCrew(candidate, crewId, date);
        if (mine.length === 0) return false;
        const theirs = [addDays(date, -1), date, addDays(date, 1)]
          .flatMap((day) => utcRangesForCrew(other, crewId, day));
        return mine.some(([start, end]) => theirs.some(([otherStart, otherEnd]) => start < otherEnd && otherStart < end));
      });
      if (found) {
        conflicts.push({
          crewId,
          conflictingCommitmentId: other.commitmentId,
          conflictingCommunityId: other.communityId,
          date: found,
        });
      }
    }
  }
  return conflicts;
}

export function assertNoCrewAssignmentConflicts(
  candidate: CrewOccupancy,
  existing: readonly CrewOccupancy[],
): void {
  const conflicts = findCrewAssignmentConflicts(candidate, existing);
  if (conflicts.length === 0) return;
  const first = conflicts[0];
  throw new ConflictError(
    `Crew ${first.crewId} is already committed to commitment ${first.conflictingCommitmentId}`
      + ` (community ${first.conflictingCommunityId}) at overlapping times on ${first.date}`,
    conflicts.map((conflict) => ({
      code: 'CREW_ASSIGNMENT_OVERLAP',
      field: 'crewIds',
      message: `Crew ${conflict.crewId} overlaps commitment ${conflict.conflictingCommitmentId} on ${conflict.date}`,
      ...conflict,
    })),
  );
}

// ---------------------------------------------------------------------------
// Change classification
// ---------------------------------------------------------------------------

export interface CommitmentSupplyState {
  terms: CrewCapacityTerms;
  effectiveFrom: string;
  effectiveTo: string;
  quantity: number;
}

export interface SupplyChangeAssessment {
  changeKinds: CapacityChangeKind[];
  /**
   * True when any crew-day in the current effective range loses productive minutes,
   * an offering is withdrawn, or the legacy quantity drops. Reductions are never
   * applied without the platform confirming existing obligations stay covered.
   */
  reducesSupply: boolean;
}

export function assessSupplyChange(
  before: CommitmentSupplyState,
  after: CommitmentSupplyState,
): SupplyChangeAssessment {
  const kinds = new Set<CapacityChangeKind>();
  const beforeCrews = before.terms.crewIds ?? [];
  const afterCrews = after.terms.crewIds ?? [];
  if (afterCrews.some((crewId) => !beforeCrews.includes(crewId))) kinds.add(CAPACITY_CHANGE_KIND.CREWS_ADDED);
  if (beforeCrews.some((crewId) => !afterCrews.includes(crewId))) kinds.add(CAPACITY_CHANGE_KIND.CREWS_REMOVED);
  if (after.effectiveTo > before.effectiveTo) kinds.add(CAPACITY_CHANGE_KIND.VALIDITY_EXTENDED);
  if (after.effectiveTo < before.effectiveTo) kinds.add(CAPACITY_CHANGE_KIND.VALIDITY_SHORTENED);
  const offeringsAdded = after.terms.supportedOfferingIds.some((id) => !before.terms.supportedOfferingIds.includes(id));
  const offeringsRemoved = before.terms.supportedOfferingIds.some((id) => !after.terms.supportedOfferingIds.includes(id));
  if (offeringsAdded) kinds.add(CAPACITY_CHANGE_KIND.OFFERINGS_ADDED);
  if (offeringsRemoved) kinds.add(CAPACITY_CHANGE_KIND.OFFERINGS_REMOVED);
  if (before.terms.operationalBufferPercent !== after.terms.operationalBufferPercent) {
    kinds.add(CAPACITY_CHANGE_KIND.BUFFER_CHANGED);
  }
  if (JSON.stringify(before.terms.exceptions ?? []) !== JSON.stringify(after.terms.exceptions ?? [])) {
    kinds.add(CAPACITY_CHANGE_KIND.EXCEPTIONS_CHANGED);
  }
  if (
    legacyDailyEnvelope(before.terms).daysOfWeek.join(',')
    !== legacyDailyEnvelope(after.terms).daysOfWeek.join(',')
  ) {
    kinds.add(CAPACITY_CHANGE_KIND.WORKING_DAYS_CHANGED);
  }
  if (before.quantity !== after.quantity) kinds.add(CAPACITY_CHANGE_KIND.QUANTITY_CHANGED);

  // Hours are compared per retained crew so adding or removing a crew is not read as an hours change.
  for (const crewId of beforeCrews.filter((id) => afterCrews.includes(id))) {
    const was = nominalWeeklyMinutesForCrew(before.terms, crewId);
    const now = nominalWeeklyMinutesForCrew(after.terms, crewId);
    if (now > was) kinds.add(CAPACITY_CHANGE_KIND.HOURS_INCREASED);
    if (now < was) kinds.add(CAPACITY_CHANGE_KIND.HOURS_REDUCED);
  }

  let anyCrewDayReduced = false;
  const compared = boundedRange(before);
  for (const date of eachDate(compared.effectiveFrom, compared.effectiveTo)) {
    const was = productiveMinutesByCrewForDate(before.terms, date);
    const now = date > after.effectiveTo || date < after.effectiveFrom
      ? new Map<string, number>()
      : productiveMinutesByCrewForDate(after.terms, date);
    for (const [crewId, minutes] of was) {
      if ((now.get(crewId) ?? 0) < minutes) {
        anyCrewDayReduced = true;
        break;
      }
    }
    if (anyCrewDayReduced) break;
  }

  return {
    changeKinds: CHANGE_KIND_ORDER.filter((kind) => kinds.has(kind)),
    reducesSupply: anyCrewDayReduced || offeringsRemoved || after.quantity < before.quantity,
  };
}

function nominalWeeklyMinutesForCrew(terms: CrewCapacityTerms, crewId: string): number {
  const override = terms.crewSchedules?.find((item) => item.crewId === crewId);
  const days = override?.workingDays ?? terms.workingDays;
  const working = intervalsToMinutes(override?.workingIntervals ?? terms.workingIntervals);
  const breaks = intervalsToMinutes(override?.breakIntervals ?? terms.breakIntervals);
  return days.length * Math.max(0, wallMinutes(working) - wallMinutes(breaks));
}
