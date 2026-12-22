import {
  CAPACITY_CHANGE_KIND,
  CAPACITY_UNIT,
  CrewCapacityTerms,
  assertNoCrewAssignmentConflicts,
  assessSupplyChange,
  calculateCommittedCapacity,
  capacityPoolIdFor,
  findCrewAssignmentConflicts,
  illustrativeServiceThroughput,
  legacyDailyEnvelope,
  validateCrewCapacityTerms,
} from './crew-capacity';

/** Monday 2026-01-05 .. Sunday 2026-01-11. */
const WEEK = { effectiveFrom: '2026-01-05', effectiveTo: '2026-01-11' };

function terms(overrides: Partial<CrewCapacityTerms> = {}): CrewCapacityTerms {
  return {
    capacityUnit: CAPACITY_UNIT.CREW_MINUTES,
    timezone: 'Asia/Kolkata',
    workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'],
    workingIntervals: [{ startTime: '09:00', endTime: '18:00' }],
    breakIntervals: [{ startTime: '13:00', endTime: '14:00' }],
    supportedOfferingIds: ['pkg-wash'],
    operationalBufferPercent: 0,
    crewIds: ['crew-a'],
    ...overrides,
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    const details = (error as { details?: Array<{ code?: string }> }).details;
    return details?.[0]?.code ?? (error as Error).message;
  }
  return undefined;
}

describe('crew-minute capacity calculation', () => {
  it('T01: one crew 09:00-18:00 with a 1h break yields 480 productive minutes a day', () => {
    const summary = calculateCommittedCapacity(validateCrewCapacityTerms(terms(), WEEK, { requireCrews: true }), WEEK);

    expect(summary.peakDailyProductiveCrewMinutes).toBe(480);
    expect(summary.productiveCrewMinutesByDay.MONDAY).toBe(480);
    expect(summary.productiveCrewMinutesByDay.SATURDAY).toBeUndefined();
    expect(summary.totalProductiveCrewMinutes).toBe(2400);
    expect(summary.serviceDayCount).toBe(5);
    // Duration comes from the catalog offering; 10 is the worked example's input, not a constant.
    expect(illustrativeServiceThroughput(summary.peakDailyProductiveCrewMinutes, 10)).toBe(48);
    expect(illustrativeServiceThroughput(summary.totalProductiveCrewMinutes, 10)).toBe(240);
  });

  it('T02: a two-person crew is one resource; minutes are not multiplied by members', () => {
    const summary = calculateCommittedCapacity(terms({ crewIds: ['crew-of-two'] }), WEEK);

    expect(summary.crewCount).toBe(1);
    expect(summary.peakDailyProductiveCrewMinutes).toBe(480);
    expect(summary.peakDailyProductiveCrewMinutes).not.toBe(960);
  });

  it('T03: two crews yield 960 productive minutes a day', () => {
    const summary = calculateCommittedCapacity(terms({ crewIds: ['crew-a', 'crew-b'] }), WEEK);

    expect(summary.crewCount).toBe(2);
    expect(summary.peakDailyProductiveCrewMinutes).toBe(960);
    expect(summary.totalProductiveCrewMinutes).toBe(4800);
  });

  it('T04: multiple working intervals are summed, breaks subtracted', () => {
    const value = validateCrewCapacityTerms(terms({
      workingIntervals: [
        { startTime: '14:00', endTime: '19:00' },
        { startTime: '08:00', endTime: '12:00' },
      ],
      breakIntervals: [{ startTime: '10:00', endTime: '10:30' }],
    }), WEEK, { requireCrews: true });

    expect(value.workingIntervals[0].startTime).toBe('08:00');
    expect(calculateCommittedCapacity(value, WEEK).peakDailyProductiveCrewMinutes).toBe(240 + 300 - 30);
  });

  it('applies the buffer as advisory only and never to the committed total', () => {
    const summary = calculateCommittedCapacity(terms({ operationalBufferPercent: 15 }), WEEK);

    expect(summary.totalProductiveCrewMinutes).toBe(2400);
    expect(summary.advisorySellableCrewMinutes).toBe(2040);
  });

  it('calculates proposals without crews from crewCount', () => {
    const summary = calculateCommittedCapacity(terms({ crewIds: undefined, crewCount: 3 }), WEEK);
    expect(summary.peakDailyProductiveCrewMinutes).toBe(1440);
  });

  it('applies holidays, reduced-hour exceptions and per-crew schedules', () => {
    const value = validateCrewCapacityTerms(terms({
      crewIds: ['crew-a', 'crew-b'],
      crewSchedules: [{ crewId: 'crew-b', workingDays: ['MONDAY'], breakIntervals: [] }],
      exceptions: [
        { date: '2026-01-06', workingIntervals: [], note: 'Holiday' },
        { date: '2026-01-05', crewIds: ['crew-a'], workingIntervals: [{ startTime: '09:00', endTime: '13:00' }] },
      ],
    }), WEEK, { requireCrews: true });
    const summary = calculateCommittedCapacity(value, WEEK);

    // Mon: crew-a 240 (exception) + crew-b 540 (no break); Tue closed; Wed-Fri crew-a 480.
    expect(summary.totalProductiveCrewMinutes).toBe(240 + 540 + 3 * 480);
    expect(summary.serviceDayCount).toBe(4);
    expect(summary.productiveCrewMinutesByDay.MONDAY).toBe(480 + 540);
  });

  it('measures elapsed time across a DST transition', () => {
    const range = { effectiveFrom: '2026-03-08', effectiveTo: '2026-03-08' };
    const summary = calculateCommittedCapacity(terms({
      timezone: 'America/New_York',
      workingDays: ['SUNDAY'],
      workingIntervals: [{ startTime: '00:00', endTime: '06:00' }],
      breakIntervals: [],
    }), range);

    expect(summary.totalProductiveCrewMinutes).toBe(300);
  });

  it('derives the legacy daily envelope from the terms', () => {
    expect(legacyDailyEnvelope(terms({
      crewIds: ['crew-a', 'crew-b'],
      crewSchedules: [{ crewId: 'crew-b', workingDays: ['SATURDAY'], workingIntervals: [{ startTime: '07:00', endTime: '12:00' }] }],
    }))).toEqual({
      dailyWindow: { startTime: '07:00', endTime: '18:00' },
      daysOfWeek: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'],
    });
  });
});

describe('crew-minute terms validation', () => {
  const validate = (overrides: Partial<CrewCapacityTerms>, range = WEEK) =>
    () => validateCrewCapacityTerms(terms(overrides), range, { requireCrews: true });

  it.each([
    ['break outside working hours', { breakIntervals: [{ startTime: '18:30', endTime: '19:00' }] }, 'BREAK_OUTSIDE_WORKING_HOURS'],
    ['break straddling an interval edge', { breakIntervals: [{ startTime: '17:30', endTime: '18:30' }] }, 'BREAK_OUTSIDE_WORKING_HOURS'],
    ['overlapping breaks', {
      breakIntervals: [{ startTime: '12:00', endTime: '13:00' }, { startTime: '12:30', endTime: '13:30' }],
    }, 'OVERLAPPING_BREAKS'],
    ['overlapping working intervals', {
      workingIntervals: [{ startTime: '09:00', endTime: '13:00' }, { startTime: '12:00', endTime: '18:00' }],
    }, 'OVERLAPPING_WORKING_INTERVALS'],
    ['overnight interval', { workingIntervals: [{ startTime: '22:00', endTime: '06:00' }], breakIntervals: [] }, 'OVERNIGHT_INTERVAL_UNSUPPORTED'],
    ['zero-length interval', { workingIntervals: [{ startTime: '09:00', endTime: '09:00' }], breakIntervals: [] }, 'EMPTY_INTERVAL'],
    ['malformed time', { workingIntervals: [{ startTime: '9:00', endTime: '18:00' }] }, 'INVALID_TIME'],
    ['breaks consuming all working time', {
      workingIntervals: [{ startTime: '09:00', endTime: '10:00' }],
      breakIntervals: [{ startTime: '09:00', endTime: '10:00' }],
    }, 'NO_PRODUCTIVE_CAPACITY'],
    ['unsupported timezone', { timezone: 'Mars/Olympus' }, 'UNSUPPORTED_TIMEZONE'],
    ['duplicate crews', { crewIds: ['crew-a', 'crew-a'] }, 'DUPLICATE_CREW_ASSIGNMENT'],
    ['no crews on a commitment', { crewIds: [] }, 'CREW_ASSIGNMENT_REQUIRED'],
    ['crew count mismatch', { crewIds: ['crew-a'], crewCount: 2 }, 'CREW_COUNT_MISMATCH'],
    ['duplicate offerings', { supportedOfferingIds: ['pkg-wash', 'pkg-wash'] }, 'DUPLICATE_OFFERING'],
    ['buffer above the limit', { operationalBufferPercent: 90 }, 'INVALID_OPERATIONAL_BUFFER'],
    ['exception outside the range', {
      exceptions: [{ date: '2026-02-01', workingIntervals: [] }],
    }, 'EXCEPTION_OUTSIDE_RANGE'],
    ['two exceptions for the same crew and date', {
      exceptions: [
        { date: '2026-01-05', workingIntervals: [] },
        { date: '2026-01-05', crewIds: ['crew-a'], workingIntervals: [] },
      ],
    }, 'DUPLICATE_EXCEPTION'],
    ['schedule for an unassigned crew', { crewSchedules: [{ crewId: 'crew-z' }] }, 'CREW_SCHEDULE_UNKNOWN_CREW'],
  ])('T05: rejects %s', (_label, overrides, code) => {
    expect(codeOf(validate(overrides as Partial<CrewCapacityTerms>))).toBe(code);
  });

  it('rejects an inverted effective range and a range over 366 days', () => {
    expect(codeOf(validate({}, { effectiveFrom: '2026-02-01', effectiveTo: '2026-01-01' }))).toBe('INVALID_EFFECTIVE_RANGE');
    expect(codeOf(validate({}, { effectiveFrom: '2026-01-01', effectiveTo: '2027-01-02' }))).toBe('INVALID_EFFECTIVE_RANGE');
    expect(codeOf(validate({}, { effectiveFrom: '2026-02-30', effectiveTo: '2026-03-01' }))).toBe('INVALID_DATE');
  });

  it('T05: rejects a schedule with no working day inside the range', () => {
    expect(codeOf(validate({ workingDays: ['SATURDAY'] }, { effectiveFrom: '2026-01-05', effectiveTo: '2026-01-09' })))
      .toBe('NO_PRODUCTIVE_CAPACITY');
  });

  it('allows proposals without crews', () => {
    expect(() => validateCrewCapacityTerms(terms({ crewIds: undefined, crewCount: 2 }), WEEK, { requireCrews: false }))
      .not.toThrow();
  });
});

describe('crew assignment overlap', () => {
  const occupancy = (commitmentId: string, overrides: Partial<CrewCapacityTerms> = {}, range = WEEK, communityId = 'community-1') => ({
    commitmentId,
    communityId,
    effectiveFrom: range.effectiveFrom,
    effectiveTo: range.effectiveTo,
    terms: terms(overrides),
  });

  it('T06: rejects the same crew at overlapping times, even in another community', () => {
    const candidate = occupancy('cmt_new', { workingIntervals: [{ startTime: '17:00', endTime: '20:00' }], breakIntervals: [] });
    const existing = [occupancy('cmt_old', {}, WEEK, 'community-2')];

    expect(findCrewAssignmentConflicts(candidate, existing)).toEqual([
      { crewId: 'crew-a', conflictingCommitmentId: 'cmt_old', conflictingCommunityId: 'community-2', date: '2026-01-05' },
    ]);
    expect(codeOf(() => assertNoCrewAssignmentConflicts(candidate, existing))).toBe('CREW_ASSIGNMENT_OVERLAP');
  });

  it('T06: compares instants across timezones', () => {
    // 09:00-18:00 IST = 03:30-12:30 UTC; 05:00-06:00 UTC = 05:00 in Europe/London (winter).
    const candidate = occupancy('cmt_new', {
      timezone: 'Europe/London',
      workingIntervals: [{ startTime: '05:00', endTime: '06:00' }],
      breakIntervals: [],
    });
    expect(findCrewAssignmentConflicts(candidate, [occupancy('cmt_old')])).toHaveLength(1);
  });

  it('T07: accepts the same crew at non-overlapping times, days or dates', () => {
    const morning = occupancy('cmt_old', { workingIntervals: [{ startTime: '06:00', endTime: '09:00' }], breakIntervals: [] });
    const weekend = occupancy('cmt_weekend', { workingDays: ['SATURDAY', 'SUNDAY'] });
    const nextWeek = occupancy('cmt_next', {}, { effectiveFrom: '2026-01-12', effectiveTo: '2026-01-18' });

    expect(findCrewAssignmentConflicts(occupancy('cmt_new'), [morning, weekend, nextWeek])).toEqual([]);
  });

  it('T07: a crew closed by an exception is free that day', () => {
    const existing = occupancy('cmt_old', {
      workingDays: ['MONDAY'],
      exceptions: [{ date: '2026-01-05', workingIntervals: [] }],
    });
    const candidate = occupancy('cmt_new', { workingDays: ['MONDAY'] });

    expect(findCrewAssignmentConflicts(candidate, [existing])).toEqual([]);
  });

  it('T08: accepts different crews at the same time', () => {
    expect(findCrewAssignmentConflicts(
      occupancy('cmt_new', { crewIds: ['crew-b'] }),
      [occupancy('cmt_old', { crewIds: ['crew-a'] })],
    )).toEqual([]);
  });
});

describe('shared resource pool', () => {
  it('T09: pool identity is deterministic and independent of crew order', () => {
    const a = capacityPoolIdFor({ vendorId: 'vendor-1', communityId: 'community-1', crewIds: ['crew-b', 'crew-a'] });
    const b = capacityPoolIdFor({ vendorId: 'vendor-1', communityId: 'community-1', crewIds: ['crew-a', 'crew-b'] });

    expect(a).toBe(b);
    expect(a).toMatch(/^pool_[0-9a-f]{24}$/);
    expect(capacityPoolIdFor({ vendorId: 'vendor-1', communityId: 'community-2', crewIds: ['crew-a', 'crew-b'] })).not.toBe(a);
  });

  it('T09: supply shared by several offerings is counted once', () => {
    const single = calculateCommittedCapacity(terms(), WEEK);
    const shared = calculateCommittedCapacity(terms({ supportedOfferingIds: ['pkg-wash', 'pkg-premium', 'pkg-interior'] }), WEEK);

    expect(shared.totalProductiveCrewMinutes).toBe(single.totalProductiveCrewMinutes);
  });

  it('T09: a second commitment for another offering cannot reuse the same crew time', () => {
    const existing = { commitmentId: 'cmt_wash', communityId: 'community-1', ...WEEK, terms: terms() };
    const candidate = {
      commitmentId: 'cmt_premium',
      communityId: 'community-1',
      ...WEEK,
      terms: terms({ supportedOfferingIds: ['pkg-premium'] }),
    };

    expect(codeOf(() => assertNoCrewAssignmentConflicts(candidate, [existing]))).toBe('CREW_ASSIGNMENT_OVERLAP');
  });
});

describe('supply change classification', () => {
  const state = (overrides: Partial<CrewCapacityTerms> = {}, effectiveTo = '2026-01-11', quantity = 10) => ({
    terms: terms(overrides),
    effectiveFrom: '2026-01-05',
    effectiveTo,
    quantity,
  });

  it('classifies an extension as a non-reducing change', () => {
    expect(assessSupplyChange(state(), state({}, '2026-01-31'))).toEqual({
      changeKinds: [CAPACITY_CHANGE_KIND.VALIDITY_EXTENDED],
      reducesSupply: false,
    });
  });

  it('classifies adding a crew without reading it as an hours change', () => {
    expect(assessSupplyChange(state(), state({ crewIds: ['crew-a', 'crew-b'] }))).toEqual({
      changeKinds: [CAPACITY_CHANGE_KIND.CREWS_ADDED],
      reducesSupply: false,
    });
  });

  it.each([
    ['fewer hours', { workingIntervals: [{ startTime: '09:00', endTime: '17:00' }] }, '2026-01-11', 10, CAPACITY_CHANGE_KIND.HOURS_REDUCED],
    ['a removed crew', { crewIds: ['crew-b'] }, '2026-01-11', 10, CAPACITY_CHANGE_KIND.CREWS_REMOVED],
    ['a shorter validity', {}, '2026-01-07', 10, CAPACITY_CHANGE_KIND.VALIDITY_SHORTENED],
    ['a removed working day', { workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY'] }, '2026-01-11', 10, CAPACITY_CHANGE_KIND.WORKING_DAYS_CHANGED],
    ['a withdrawn offering', { supportedOfferingIds: ['pkg-other'] }, '2026-01-11', 10, CAPACITY_CHANGE_KIND.OFFERINGS_REMOVED],
    ['a new holiday', { exceptions: [{ date: '2026-01-07', workingIntervals: [] }] }, '2026-01-11', 10, CAPACITY_CHANGE_KIND.EXCEPTIONS_CHANGED],
    ['a lower legacy quantity', {}, '2026-01-11', 5, CAPACITY_CHANGE_KIND.QUANTITY_CHANGED],
  ])('flags %s as a reduction', (_label, overrides, effectiveTo, quantity, kind) => {
    const result = assessSupplyChange(state(), state(overrides as Partial<CrewCapacityTerms>, effectiveTo as string, quantity as number));
    expect(result.reducesSupply).toBe(true);
    expect(result.changeKinds).toContain(kind);
  });

  it('treats moving hours without losing any crew-day minutes as non-reducing', () => {
    const result = assessSupplyChange(state(), state({ workingIntervals: [{ startTime: '08:00', endTime: '18:00' }] }));
    expect(result).toEqual({ changeKinds: [CAPACITY_CHANGE_KIND.HOURS_INCREASED], reducesSupply: false });
  });
});
