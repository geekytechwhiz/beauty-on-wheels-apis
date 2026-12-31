import { DEFAULT_TIMEZONE } from './constants';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The calendar date in the business time zone. */
export function civilDate(instant: Date, timeZone: string = DEFAULT_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

export function addCivilDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The instant of a wall-clock time. `24:00` is midnight at the end of the date. */
export function zonedInstant(date: string, clock: string, timeZone: string = DEFAULT_TIMEZONE): Date {
  const [hour, minute] = clock.split(':').map(Number);
  const asUtc = Date.parse(`${date}T00:00:00Z`) + (hour * 60 + minute) * 60_000;
  const offset = (instant: number) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
    }).formatToParts(new Date(instant));
    const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    return Date.UTC(read('year'), read('month') - 1, read('day'), read('hour'), read('minute')) - instant;
  };
  const first = asUtc - offset(asUtc);
  return new Date(asUtc - offset(first));
}
