import { ValidationError } from '@api-hub/utils';

import { zonedClock } from './time';

/** Monday is 0, matching the partner visit planner. Sunday is 6. */
export const VISIT_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const;
export type VisitWeekday = (typeof VISIT_WEEKDAYS)[number];

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

export function weekdayLabel(day: VisitWeekday): string {
  return WEEKDAY_LABELS[day];
}

export function todayInTimeZone(timeZone: string, now: Date): string {
  return zonedClock(timeZone, now).date;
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

function assertTimeZone(timeZone: string): void {
  try {
    Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new ValidationError('timezone must be an IANA timezone');
  }
}
