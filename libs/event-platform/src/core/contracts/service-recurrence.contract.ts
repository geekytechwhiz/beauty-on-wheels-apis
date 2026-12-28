/**
 * How often one included service of a subscription is performed. Configured in Catalog,
 * planned by Availability and shown by Booking, so the three share one definition.
 * It says nothing about billing: a weekly rule on a monthly package is billed monthly.
 */

export const SERVICE_WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
export type ServiceWeekday = (typeof SERVICE_WEEKDAYS)[number];

export const RECURRENCE_FREQUENCY = { WEEKLY: 'weekly' } as const;
export type RecurrenceFrequency = (typeof RECURRENCE_FREQUENCY)[keyof typeof RECURRENCE_FREQUENCY];

export const ENTITLEMENT_POLICY = {
  /** Every date the rule produces inside a paid billing cycle is delivered; a longer month has more visits. */
  EVERY_OCCURRENCE: 'everyOccurrence',
  /** `visitsPerPeriod` visits per billing cycle. The behaviour of packages without a recurrence rule. */
  FIXED_PER_BILLING_CYCLE: 'fixedPerBillingCycle',
} as const;
export type EntitlementPolicy = (typeof ENTITLEMENT_POLICY)[keyof typeof ENTITLEMENT_POLICY];

export const MAX_RECURRENCE_INTERVAL_WEEKS = 4;

export interface ServiceRecurrence {
  frequency: RecurrenceFrequency;
  /** 1 = every week, 2 = alternate weeks. Weeks are counted in 7-day blocks from the plan's first day. */
  interval: number;
  visitsPerWeek: number;
  /** Fixed by the package. Absent: the customer chooses `visitsPerWeek` days of the visit window. */
  daysOfWeek?: ServiceWeekday[];
  entitlementPolicy: EntitlementPolicy;
}

const DAY_MS = 86_400_000;
const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00.000Z`) / DAY_MS);

export function serviceWeekdayOf(date: string): ServiceWeekday {
  return SERVICE_WEEKDAYS[(new Date(`${date}T00:00:00.000Z`).getUTCDay() + 6) % 7];
}

/** True when the rule is due on the civil date. `anchorDate` is the first day of the plan, never of a later cycle. */
export function recursOn(
  rule: Pick<ServiceRecurrence, 'interval'>,
  days: ReadonlySet<ServiceWeekday>,
  anchorDate: string,
  date: string,
): boolean {
  const elapsed = dayNumber(date) - dayNumber(anchorDate);
  return elapsed >= 0 && Math.floor(elapsed / 7) % rule.interval === 0 && days.has(serviceWeekdayOf(date));
}

/** Shortest and longest length of one billing cycle in days. One-time packages have no cycle. */
const CYCLE_DAYS: Record<string, readonly [number, number]> = { weekly: [7, 7], monthly: [28, 31], yearly: [365, 366] };

export interface VisitRange {
  min: number;
  max: number;
}

/**
 * Fewest and most visits a rule can produce in one billing cycle, counted over every possible
 * start day and cycle length. Undefined when the billing period has no cycle.
 * `daysOfWeek` absent means the customer chooses; any choice then stays inside the range.
 */
export function visitsPerCycleRange(
  rule: Pick<ServiceRecurrence, 'interval' | 'visitsPerWeek' | 'daysOfWeek'>,
  billingPeriod: string,
): VisitRange | undefined {
  const lengths = CYCLE_DAYS[billingPeriod];
  if (!lengths) return undefined;
  // Adjacent days cluster the most, so they bound every choice the customer could make.
  const weekdays = rule.daysOfWeek
    ? rule.daysOfWeek.map((day) => SERVICE_WEEKDAYS.indexOf(day))
    : Array.from({ length: rule.visitsPerWeek }, (_, index) => index);
  const period = 7 * rule.interval;
  const count = (start: number, length: number) =>
    Array.from({ length }, (_, offset) => (start + offset) % period).filter((day) => weekdays.includes(day)).length;
  const starts = Array.from({ length: period }, (_, index) => index);
  return {
    min: Math.min(...starts.map((start) => count(start, lengths[0]))),
    max: Math.max(...starts.map((start) => count(start, lengths[1]))),
  };
}
