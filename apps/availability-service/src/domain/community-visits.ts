import { createHash } from 'crypto';
import { ValidationError } from '@api-hub/utils';

import { addCivilDays, isValidDate, isValidTime, zonedClock } from './time';

/** Monday is 0, matching the partner visit planner. Sunday is 6. */
export const VISIT_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;
export type VisitWeekday = (typeof VISIT_WEEKDAYS)[number];

export const VISIT_HORIZON_DAYS = 28;
export const SHARED_CREW_ID = 'shared';

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

export interface VisitWindowInput {
  days: number[];
  startTime: string;
  endTime: string;
  effectiveDate: string;
  timezone: string;
  oneOff: boolean;
  crewId?: string;
}

export interface DatedVisitWindow {
  date: string;
  startAt: string;
  endAt: string;
  overnight: boolean;
}

export function visitIdFor(scheduleId: string, date: string): string {
  const digest = createHash('sha256').update(`${scheduleId}|${date}`).digest('hex').slice(0, 24);
  return `vst_${digest}`;
}

export function crewKey(crewId?: string): string {
  const value = crewId?.trim();
  return value || SHARED_CREW_ID;
}

export function weekdayIndex(date: string): VisitWeekday {
  const [year, month, day] = date.split('-').map(Number);
  const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return ((utcDay + 6) % 7) as VisitWeekday;
}

export function weekdayLabel(day: VisitWeekday): string {
  return WEEKDAY_LABELS[day];
}

export function todayInTimeZone(timeZone: string, now: Date): string {
  return zonedClock(timeZone, now).date;
}

export function durationMinutes(startTime: string, endTime: string): number {
  const start = minutes(startTime);
  const end = minutes(endTime);
  if (end === start) {
    throw new ValidationError('Start and finish times must be different');
  }
  return end > start ? end - start : end + 1440 - start;
}

export function isOvernight(startTime: string, endTime: string): boolean {
  return minutes(endTime) < minutes(startTime);
}

/** UTC instant for a civil date and clock time in an IANA timezone. */
export function zonedInstant(date: string, time: string, timeZone: string): Date {
  assertTimeZone(timeZone);
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  let utc = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const clock = zonedClock(timeZone, new Date(utc));
    const [gotYear, gotMonth, gotDay] = clock.date.split('-').map(Number);
    const [gotHour, gotMinute] = clock.time.split(':').map(Number);
    const delta = Date.UTC(year, month - 1, day, hour, minute) - Date.UTC(gotYear, gotMonth - 1, gotDay, gotHour, gotMinute);
    if (delta === 0) {
      return new Date(utc);
    }
    utc += delta;
  }
  const resolved = zonedClock(timeZone, new Date(utc));
  if (resolved.date !== date || resolved.time !== time) {
    throw new ValidationError('The visit time does not exist in this timezone');
  }
  return new Date(utc);
}

export function datedWindow(date: string, startTime: string, endTime: string, timeZone: string): DatedVisitWindow {
  if (!isValidDate(date) || !isValidTime(startTime) || !isValidTime(endTime)) {
    throw new ValidationError('Visit date and times must be valid');
  }
  durationMinutes(startTime, endTime);
  const overnight = isOvernight(startTime, endTime);
  const endDate = overnight ? addCivilDays(date, 1) : date;
  const startAt = zonedInstant(date, startTime, timeZone);
  const endAt = zonedInstant(endDate, endTime, timeZone);
  if (endAt.getTime() <= startAt.getTime()) {
    throw new ValidationError('The visit finish must be after it starts');
  }
  return { date, startAt: startAt.toISOString(), endAt: endAt.toISOString(), overnight };
}

export function occurrenceDates(input: VisitWindowInput, fromDate: string, throughDate: string): string[] {
  const dates: string[] = [];
  let cursor = fromDate < input.effectiveDate ? input.effectiveDate : fromDate;
  while (cursor <= throughDate && dates.length <= VISIT_HORIZON_DAYS + 1) {
    if (input.oneOff) {
      if (cursor === input.effectiveDate) dates.push(cursor);
      break;
    }
    if (input.days.includes(weekdayIndex(cursor))) dates.push(cursor);
    cursor = addCivilDays(cursor, 1);
  }
  return dates;
}

export type BookableBlock = 'cancelled' | 'past' | 'cutoff' | 'capacity' | 'coverage' | 'inactive';

export function bookableBlock(input: {
  status: 'scheduled' | 'cancelled';
  startAt: string;
  endAt: string;
  bookingCutoffMinutes: number;
  capacity: number;
  bookedCount: number;
  heldCount: number;
  units?: number;
  covered: boolean;
  vendorActive: boolean;
  now: Date;
}): BookableBlock | null {
  if (!input.vendorActive) return 'inactive';
  if (!input.covered) return 'coverage';
  if (input.status !== 'scheduled') return 'cancelled';
  const now = input.now.getTime();
  if (Date.parse(input.endAt) <= now) return 'past';
  const cutoffAt = Date.parse(input.startAt) - input.bookingCutoffMinutes * 60_000;
  if (now >= cutoffAt) return 'cutoff';
  const units = input.units ?? 1;
  if (input.bookedCount + input.heldCount + units > input.capacity) return 'capacity';
  return null;
}

function minutes(time: string): number {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

function assertTimeZone(timeZone: string): void {
  try {
    Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new ValidationError('timezone must be an IANA timezone');
  }
}
