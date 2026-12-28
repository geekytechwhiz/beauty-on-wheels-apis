import * as recurrence from './visit-recurrence';
import {
  AUTO_RENEW_VISIT_HORIZON_MONTHS,
  addCalendarMonths,
  billingPeriodsInHorizon,
  expandPreferredServiceDates,
  planServiceStartDate,
  requirePreferredDays,
  visitHorizonEndDate,
} from './visit-recurrence';

describe('visit recurrence', () => {
  it('expands preferred days in the community timezone civil calendar', () => {
    // 2026-01-05 is Monday (UTC civil).
    expect(expandPreferredServiceDates('2026-01-05', '2026-01-11', ['MON', 'WED', 'FRI'])).toEqual([
      '2026-01-05',
      '2026-01-07',
      '2026-01-09',
    ]);
  });

  it('resolves the activation civil day in Asia/Kolkata', () => {
    expect(planServiceStartDate('2026-01-01T18:30:00.000Z', 'Asia/Kolkata')).toBe('2026-01-02');
    expect(planServiceStartDate('2026-01-01T18:29:00.000Z', 'Asia/Kolkata')).toBe('2026-01-01');
  });

  it('uses a six-month inclusive horizon for auto-renew plans', () => {
    expect(addCalendarMonths('2026-01-15', AUTO_RENEW_VISIT_HORIZON_MONTHS)).toBe('2026-07-15');
    expect(visitHorizonEndDate('2026-01-15', {
      autoRenew: true,
      billingPeriod: 'weekly',
      entitlements: [{ serviceId: 'a', quantity: 2 }],
    })).toBe('2026-07-14');
  });

  it('counts weekly periods across the auto-renew horizon', () => {
    expect(billingPeriodsInHorizon('2026-01-05', '2026-07-04', 'weekly', true)).toBe(26);
    expect(billingPeriodsInHorizon('2026-01-05', '2026-01-11', 'weekly', false)).toBe(1);
  });

  it('rejects missing preferred days instead of inventing defaults', () => {
    expect(() => requirePreferredDays(undefined)).toThrow(/preferredDays/);
    expect(() => requirePreferredDays([])).toThrow(/preferredDays/);
    expect(requirePreferredDays(['MON', 'MON', 'WED'])).toEqual(['MON', 'WED']);
  });
});

describe('month ends and start dates', () => {
  it.each([
    ['2027-01-31', 1, '2027-02-28'],
    ['2028-01-31', 1, '2028-02-29'],
    ['2027-08-31', 6, '2028-02-29'],
    ['2027-01-15', 1, '2027-02-15'],
    ['2027-12-31', 2, '2028-02-29'],
  ])('EG-R08 %s plus %i months is %s', (start, months, expected) => {
    expect(recurrence.addCalendarMonths(start, months)).toBe(expected);
  });

  it('uses the later of today and the requested start', () => {
    const plan = (requestedStartDate?: string) => ({ visitWindow: { visitWindowId: 'w', label: 'W', timezone: 'Asia/Kolkata' }, requestedStartDate });
    expect(recurrence.planningStartDate(plan('2027-01-05'), '2027-01-01T20:00:00.000Z')).toBe('2027-01-05');
    expect(recurrence.planningStartDate(plan('2027-01-01'), '2027-01-01T20:00:00.000Z')).toBe('2027-01-02');
    expect(recurrence.planningStartDate(plan(), '2027-01-01T20:00:00.000Z')).toBe('2027-01-02');
  });

  it('accepts short and full day names only', () => {
    expect(recurrence.normalizeVisitDay('saturday')).toBe('SAT');
    expect(recurrence.normalizeVisitDay('SAT')).toBe('SAT');
    expect(recurrence.normalizeVisitDay('SATUR')).toBeUndefined();
  });
});
