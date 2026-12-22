import { addCalendarMonths, addDays, maxDate, type DateRange } from './calendar';

export interface HorizonPolicy {
  /** Rolling sale horizon in calendar months (product requirement: 6). */
  horizonMonths: number;
  /**
   * Furthest a customer may start a plan after today. The horizon must cover a
   * full `horizonMonths` plan beginning on the latest allowed start date.
   */
  maxFutureStartDays: number;
}

/**
 * Inventory horizon in the pool timezone: from today through the last day of a
 * `horizonMonths` plan starting `maxFutureStartDays` from today. Calendar months,
 * not a fixed day count, so month-end and leap-year lengths are respected.
 */
export function inventoryHorizon(today: string, policy: HorizonPolicy): DateRange {
  const latestStart = addDays(today, policy.maxFutureStartDays);
  return { from: today, to: addDays(addCalendarMonths(latestStart, policy.horizonMonths), -1) };
}

/**
 * Dates a generation run must write. Includes dates up to the previously
 * published coverage so a shortened or cancelled commitment zeroes them,
 * and never reaches into the past.
 */
export function generationRange(
  today: string,
  policy: HorizonPolicy,
  previousCoverageThrough: string | undefined,
): DateRange {
  const horizon = inventoryHorizon(today, policy);
  return {
    from: today,
    to: previousCoverageThrough ? maxDate(horizon.to, previousCoverageThrough) : horizon.to,
  };
}
