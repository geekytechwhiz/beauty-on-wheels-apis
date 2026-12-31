import { DEFAULT_TIMEZONE } from './constants';

export interface QuietHours {
  /** Local HH:mm. A start later than the end crosses midnight. */
  start: string;
  end: string;
}

export const CUSTOMER_QUIET_HOURS: QuietHours = { start: '21:00', end: '07:00' };

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;

function minutesOf(clock: string): number {
  const [hour, minute] = clock.split(':').map(Number);
  return hour * 60 + minute;
}

export function safeTimeZone(timeZone: string | undefined): string {
  if (!timeZone?.trim()) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() });
    return timeZone.trim();
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function localMinutes(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? '0');
  return (read('hour') % 24) * 60 + read('minute');
}

export function isQuiet(instant: Date, timeZone: string, quiet: QuietHours): boolean {
  const now = localMinutes(instant, timeZone);
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

/** The first moment at or after `instant` outside quiet hours. */
export function nextAllowedAt(instant: Date, timeZone: string, quiet: QuietHours): Date {
  if (!isQuiet(instant, timeZone, quiet)) return instant;
  const floor = Math.floor(instant.getTime() / MINUTE_MS) * MINUTE_MS;
  const remaining = (minutesOf(quiet.end) - localMinutes(instant, timeZone) + DAY_MINUTES) % DAY_MINUTES;
  let candidate = new Date(floor + remaining * MINUTE_MS);
  // A clock change inside the window moves the wall-clock end by up to a few hours.
  for (let step = 0; step < 4 * 60 && isQuiet(candidate, timeZone, quiet); step += 1) {
    candidate = new Date(candidate.getTime() + MINUTE_MS);
  }
  return candidate;
}
