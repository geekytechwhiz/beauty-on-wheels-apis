const DAY_MS = 86_400_000;

function toMs(date: string): number {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

function fromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return fromMs(toMs(date) + days * DAY_MS);
}

/** Same day-of-month `months` later, clamped to the last day of a shorter month. */
export function addCalendarMonths(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const targetMonthIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  return fromMs(Date.UTC(targetYear, normalizedMonth, Math.min(day, lastDay)));
}

export function daysBetweenInclusive(from: string, to: string): number {
  return Math.round((toMs(to) - toMs(from)) / DAY_MS) + 1;
}

export function eachDate(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let cursor = from; cursor <= to; cursor = addDays(cursor, 1)) dates.push(cursor);
  return dates;
}

/** YYYY-MM months touched by [from, to]. */
export function eachMonth(from: string, to: string): string[] {
  const months: string[] = [];
  let cursor = `${from.slice(0, 7)}-01`;
  while (cursor.slice(0, 7) <= to.slice(0, 7)) {
    months.push(cursor.slice(0, 7));
    cursor = addCalendarMonths(cursor, 1);
  }
  return months;
}

export function monthBounds(month: string): { from: string; to: string } {
  const from = `${month}-01`;
  return { from, to: addDays(addCalendarMonths(from, 1), -1) };
}

export function maxDate(left: string, right: string): string {
  return left >= right ? left : right;
}

export function minDate(left: string, right: string): string {
  return left <= right ? left : right;
}

export interface DateRange {
  from: string;
  to: string;
}

export function intersectRanges(left: DateRange, right: DateRange): DateRange | null {
  const from = maxDate(left.from, right.from);
  const to = minDate(left.to, right.to);
  return from <= to ? { from, to } : null;
}

export function isCivilDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return fromMs(toMs(value)) === value;
}
