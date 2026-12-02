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
