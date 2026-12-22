import { planRecurrence, parsePreferredWeekdays, type RecurrenceInput } from './recurrence';
import { CapacityReservationError } from './reservation-errors';

function input(overrides: Partial<RecurrenceInput> = {}): RecurrenceInput {
  return {
    billingPeriod: 'monthly',
    autoRenew: true,
    planningStartDate: '2027-01-04',
    today: '2027-01-04',
    maxFutureStartDays: 7,
    horizonMonths: 6,
    services: [{ serviceId: 'wash', name: 'Wash', visitsPerPeriod: 4, durationMinutes: 45 }],
    preferredDays: ['MON', 'WED', 'FRI'],
    ...overrides,
  };
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof CapacityReservationError) return error.reservationCode;
    throw error;
  }
  return undefined;
}

describe('recurrence planning', () => {
  it('P3-T02 auto-renew monthly plans exactly six calendar-month cycles anchored at the start date', () => {
    const plan = planRecurrence(input());
    expect(plan.cycles.map((cycle) => [cycle.startDate, cycle.endDateExclusive])).toEqual([
      ['2027-01-04', '2027-02-04'],
      ['2027-02-04', '2027-03-04'],
      ['2027-03-04', '2027-04-04'],
      ['2027-04-04', '2027-05-04'],
      ['2027-05-04', '2027-06-04'],
      ['2027-06-04', '2027-07-04'],
    ]);
    expect(plan.planningEndDateExclusive).toBe('2027-07-04');
    expect(plan.unplannedTrailingDays).toBe(0);
    expect(plan.totalServiceOccurrences).toBe(24);
    expect(plan.totalCrewMinutes).toBe(24 * 45);
    expect(plan.cycles[0].eligibleDates[0]).toBe('2027-01-04');
    expect(plan.cycles[0].eligibleDates.every((date) => [1, 3, 5].includes(new Date(`${date}T00:00:00Z`).getUTCDay()))).toBe(true);
  });

  it('P3-T03 month-end starts clamp each cycle start instead of using a fixed day count', () => {
    const plan = planRecurrence(input({ planningStartDate: '2027-01-31', today: '2027-01-30', horizonMonths: 3 }));
    expect(plan.cycles.map((cycle) => cycle.startDate)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(plan.planningEndDateExclusive).toBe('2027-04-30');
  });

  it('P3-T04 weekly auto-renew plans only complete cycles and reports the trailing partial cycle', () => {
    const plan = planRecurrence(input({ billingPeriod: 'weekly', services: [{ serviceId: 'wash', name: 'Wash', visitsPerPeriod: 2, durationMinutes: 30 }] }));
    expect(plan.cycles).toHaveLength(25);
    expect(plan.planningEndDateExclusive).toBe('2027-06-28');
    expect(plan.unplannedTrailingDays).toBe(6);
    expect(plan.totalServiceOccurrences).toBe(50);
  });

  it('P3-T05 non-auto-renew plans reserve one billing cycle', () => {
    const plan = planRecurrence(input({ autoRenew: false }));
    expect(plan.cycles).toHaveLength(1);
    expect(plan.unplannedTrailingDays).toBe(0);
  });

  it('P3-T06 rejects unsupported periods, out-of-window starts and infeasible recurrence explicitly', () => {
    expect(codeOf(() => planRecurrence(input({ billingPeriod: 'yearly' })))).toBe('UNSUPPORTED_PACKAGE_CONFIGURATION');
    expect(codeOf(() => planRecurrence(input({ billingPeriod: 'oneTime' })))).toBe('UNSUPPORTED_PACKAGE_CONFIGURATION');
    expect(codeOf(() => planRecurrence(input({ billingPeriod: 'quarterly' })))).toBe('UNSUPPORTED_PACKAGE_CONFIGURATION');
    expect(codeOf(() => planRecurrence(input({ planningStartDate: '2027-01-03' })))).toBe('START_DATE_NOT_PERMITTED');
    expect(codeOf(() => planRecurrence(input({ planningStartDate: '2027-01-12' })))).toBe('START_DATE_NOT_PERMITTED');
    expect(
      codeOf(() =>
        planRecurrence(input({ billingPeriod: 'weekly', services: [{ serviceId: 'wash', name: 'Wash', visitsPerPeriod: 4, durationMinutes: 30 }] })),
      ),
    ).toBe('RECURRENCE_INFEASIBLE');
    expect(
      codeOf(() => planRecurrence(input({ services: [{ serviceId: 'wash', name: 'Wash', visitsPerPeriod: 4, durationMinutes: 0 }] }))),
    ).toBe('SERVICE_DURATION_NOT_CONFIGURED');
  });

  it('accepts Catalog and Vendor weekday spellings and rejects unknown days', () => {
    expect([...parsePreferredWeekdays(['MON', 'TUESDAY', 'sun'])].sort()).toEqual([0, 1, 2]);
    expect(() => parsePreferredWeekdays(['MONDAYS'])).toThrow('Unknown preferred day');
  });
});
