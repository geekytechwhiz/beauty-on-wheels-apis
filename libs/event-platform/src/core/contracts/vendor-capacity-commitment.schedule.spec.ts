import { batchItemIdentifier } from '../../engine/processor/process-batch';
import {
  civilDateInTimezone,
  clockMinutes,
  elapsedZonedMinutes,
  formatClockMinutes,
  isSupportedTimezone,
  productiveCrewDayMinutes,
  productiveSegments,
  resolveCrewDaySchedules,
  weekdayOfCivilDate,
  zonedTimeToUtcMs,
  type CrewScheduleTerms,
} from './vendor-capacity-commitment.schedule';

const terms: CrewScheduleTerms = {
  timezone: 'Asia/Kolkata',
  workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'],
  workingIntervals: [{ startTime: '09:00', endTime: '17:00' }],
  breakIntervals: [{ startTime: '13:00', endTime: '14:00' }],
  crewSchedules: [
    {
      crewId: 'crew-b',
      workingDays: ['SATURDAY'],
      workingIntervals: [{ startTime: '10:00', endTime: '12:00' }],
      breakIntervals: [],
    },
  ],
  exceptions: [
    { date: '2027-01-05', workingIntervals: [] },
    {
      date: '2027-01-06',
      crewIds: ['crew-a'],
      workingIntervals: [{ startTime: '09:00', endTime: '11:00' }],
    },
  ],
};

describe('vendor capacity commitment schedule', () => {
  it('parses and formats clock minutes', () => {
    expect(clockMinutes('13:45')).toBe(825);
    expect(formatClockMinutes(825)).toBe('13:45');
    expect(formatClockMinutes(0)).toBe('00:00');
  });

  it('derives weekdays from civil dates without local timezone influence', () => {
    expect(weekdayOfCivilDate('2027-01-04')).toBe('MONDAY');
    expect(weekdayOfCivilDate('2027-01-10')).toBe('SUNDAY');
  });

  it('validates IANA timezones', () => {
    expect(isSupportedTimezone('Asia/Kolkata')).toBe(true);
    expect(isSupportedTimezone('Mars/Olympus')).toBe(false);
    expect(isSupportedTimezone('')).toBe(false);
    expect(isSupportedTimezone(42)).toBe(false);
  });

  it('converts local wall-clock time to UTC and back to a civil date', () => {
    expect(new Date(zonedTimeToUtcMs('2027-01-04', 9 * 60, 'Asia/Kolkata')).toISOString()).toBe(
      '2027-01-04T03:30:00.000Z',
    );
    expect(civilDateInTimezone(new Date('2027-01-04T20:00:00Z'), 'Asia/Kolkata')).toBe('2027-01-05');
    expect(civilDateInTimezone(new Date('2027-01-04T03:00:00Z'), 'America/New_York')).toBe('2027-01-03');
  });

  it('resolves exceptions before crew overrides before commitment defaults', () => {
    const monday = resolveCrewDaySchedules(terms, ['crew-a', 'crew-b'], '2027-01-04');
    expect(monday[0].working).toEqual([{ start: 540, end: 1020 }]);
    expect(monday[1].working).toEqual([]);

    const closed = resolveCrewDaySchedules(terms, ['crew-a', 'crew-b'], '2027-01-05');
    expect(closed.map((day) => day.working)).toEqual([[], []]);

    const partial = resolveCrewDaySchedules(terms, ['crew-a', 'crew-b'], '2027-01-06');
    expect(partial[0]).toEqual({ crewId: 'crew-a', working: [{ start: 540, end: 660 }], breaks: [] });
    expect(partial[1].working).toEqual([]);

    const saturday = resolveCrewDaySchedules(terms, ['crew-a', 'crew-b'], '2027-01-09');
    expect(saturday[1].working).toEqual([{ start: 600, end: 720 }]);
  });

  it('subtracts breaks and merges touching productive segments', () => {
    expect(
      productiveSegments({
        working: [
          { start: 540, end: 720 },
          { start: 720, end: 1020 },
        ],
        breaks: [{ start: 780, end: 840 }],
      }),
    ).toEqual([
      { start: 540, end: 780 },
      { start: 840, end: 1020 },
    ]);
  });

  it('counts elapsed minutes across DST transitions', () => {
    // 2027-03-14: New York springs forward at 02:00 local.
    expect(elapsedZonedMinutes('2027-03-14', { start: 60, end: 240 }, 'America/New_York')).toBe(120);
    // 2027-11-07: New York falls back at 02:00 local.
    expect(elapsedZonedMinutes('2027-11-07', { start: 60, end: 240 }, 'America/New_York')).toBe(240);
    expect(
      productiveCrewDayMinutes(
        { working: [{ start: 540, end: 1020 }], breaks: [{ start: 780, end: 840 }] },
        '2027-01-04',
        'Asia/Kolkata',
      ),
    ).toBe(420);
  });
});

describe('batchItemIdentifier', () => {
  it('uses the identifier Lambda expects for each event source', () => {
    expect(batchItemIdentifier({ messageId: 'mid-1' })).toBe('mid-1');
    expect(batchItemIdentifier({ dynamodb: { SequenceNumber: '410000' } })).toBe('410000');
    expect(batchItemIdentifier({ kinesis: { sequenceNumber: '49590' } })).toBe('49590');
    expect(batchItemIdentifier({})).toBe('unknown');
    expect(batchItemIdentifier(null)).toBe('unknown');
  });
});
