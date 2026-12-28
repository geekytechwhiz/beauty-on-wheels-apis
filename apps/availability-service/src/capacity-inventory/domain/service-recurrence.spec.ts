import type { ServiceRecurrence } from '@api-hub/event-platform';

import { planAllocations, planWithFewestCrews } from './allocation-planner';
import type { CapacityBucket } from './capacity-bucket';
import { occurrenceIdFor } from './manifest';
import { planRecurrence, serviceDates, serviceDayOptions, type RecurrenceInput, type RecurrenceService } from './recurrence';

const rule = (overrides: Partial<ServiceRecurrence> = {}): ServiceRecurrence => ({
  frequency: 'weekly',
  interval: 1,
  visitsPerWeek: 2,
  daysOfWeek: ['TUE', 'FRI'],
  entitlementPolicy: 'everyOccurrence',
  ...overrides,
});

const service = (recurrence?: ServiceRecurrence, overrides: Partial<RecurrenceService> = {}): RecurrenceService => ({
  serviceId: 'exterior',
  name: 'Exterior',
  visitsPerPeriod: 8,
  durationMinutes: 10,
  ...(recurrence ? { recurrence } : {}),
  ...overrides,
});

const plan = (services: RecurrenceService[], overrides: Partial<RecurrenceInput> = {}) =>
  planRecurrence({
    billingPeriod: 'monthly',
    autoRenew: true,
    planningStartDate: '2027-01-01',
    today: '2026-12-31',
    maxFutureStartDays: 7,
    horizonMonths: 6,
    services,
    preferredDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
    ...overrides,
  });

function bucket(date: string, crewId: string, sellable = 60): CapacityBucket {
  return {
    capacityPoolId: 'pool-1', date, crewId, blockId: '0900', timezone: 'Asia/Kolkata', capacityUnit: 'crewMinutes',
    localStartTime: '09:00', localEndTime: '10:00', startAt: `${date}T03:30:00.000Z`, endAt: `${date}T04:30:00.000Z`,
    productiveIntervalId: `${crewId}-am`, commitmentId: 'c-1', commitmentVersion: 1, primaryOfferingId: 'offering-1',
    supportedOfferingIds: ['offering-1'], productiveMinutes: sellable, sellableMinutes: sellable, bufferMinutes: 0, heldMinutes: 0,
    soldMinutes: 0, availableMinutes: sellable, deficitMinutes: 0, status: 'active', blockReasons: [], retired: false,
    inventoryRevision: 1, version: 1, createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
  };
}

describe('rule-based entitlement', () => {
  it('plans every Tuesday and Friday from 1 January 2027, following the calendar in each month', () => {
    const result = plan([service(rule())]);
    expect(result.cycles).toHaveLength(6);
    expect(serviceDates(result.cycles[0].services[0], result.cycles[0])).toEqual([
      '2027-01-01', '2027-01-05', '2027-01-08', '2027-01-12', '2027-01-15', '2027-01-19', '2027-01-22', '2027-01-26', '2027-01-29',
    ]);
    expect(result.cycles.map((cycle) => cycle.services[0].occurrences)).toEqual([9, 8, 9, 9, 8, 9]);
  });

  it('keeps a fixed count when a month has more eligible days, with or without a rule', () => {
    const fixed = plan([service(rule({ entitlementPolicy: 'fixedPerBillingCycle' }), { visitsPerPeriod: 4 })]);
    expect(fixed.cycles.every((cycle) => cycle.services[0].occurrences === 4)).toBe(true);
    const plain = plan([service(undefined, { visitsPerPeriod: 4 })]);
    expect(plain.cycles.every((cycle) => cycle.services[0].occurrences === 4)).toBe(true);
    expect(plain.cycles[0].services[0].eligibleDates).toBeUndefined();
  });

  it('crosses the end of the year and a leap day by the calendar', () => {
    const result = plan([service(rule())], { planningStartDate: '2027-12-28', today: '2027-12-27' });
    const dates = result.cycles.flatMap((cycle) => serviceDates(cycle.services[0], cycle));
    expect(dates.slice(0, 3)).toEqual(['2027-12-28', '2027-12-31', '2028-01-04']);
    expect(dates).toContain('2028-02-29');
    expect(new Set(dates).size).toBe(dates.length);
    expect(result.cycles.map((cycle) => cycle.startDate).slice(0, 3)).toEqual(['2027-12-28', '2028-01-28', '2028-02-28']);
  });

  it('counts only the days left when a plan starts in the middle of a week', () => {
    const result = plan([service(rule())], { planningStartDate: '2027-01-06', today: '2027-01-05' });
    expect(serviceDates(result.cycles[0].services[0], result.cycles[0])[0]).toBe('2027-01-08');
  });

  it('refuses ten washes on nine weekend days before anything is reserved, instead of using a day twice', () => {
    const tenWashes = [service(undefined, { visitsPerPeriod: 10 })];
    // 2 to 31 January 2027 plus 1 February: ten weekend days; from 4 January: eight.
    const start = { planningStartDate: '2027-01-04', today: '2027-01-04', autoRenew: false, preferredDays: ['SAT', 'SUN'] };
    expect(() => plan(tenWashes, start)).toThrow(expect.objectContaining({ code: 'RECURRENCE_INFEASIBLE' }));
    const enough = plan(tenWashes, { ...start, planningStartDate: '2027-01-02', today: '2027-01-02' });
    expect(enough.cycles[0].eligibleDates).toHaveLength(10);
  });

  it('gives each included service its own frequency', () => {
    const interior = service(rule({ visitsPerWeek: 1, daysOfWeek: ['SAT'], interval: 2 }), { serviceId: 'interior', visitsPerPeriod: 2 });
    const first = plan([service(rule()), interior]).cycles[0];
    expect(first.services.map((item) => item.occurrences)).toEqual([9, 3]);
    expect(serviceDates(first.services[1], first)).toEqual(['2027-01-02', '2027-01-16', '2027-01-30']);
  });

  it('continues an alternate-week rule across billing cycles without a jump', () => {
    const result = plan([service(rule({ visitsPerWeek: 1, daysOfWeek: ['SAT'], interval: 2 }), { visitsPerPeriod: 2 })]);
    const dates = result.cycles.flatMap((cycle) => serviceDates(cycle.services[0], cycle)).map((date) => Date.parse(date));
    expect(new Set(dates.slice(1).map((date, index) => (date - dates[index]) / 86_400_000))).toEqual(new Set([14]));
  });

  it('uses the days the customer chose and refuses the wrong number of them', () => {
    const chosen = service(rule({ daysOfWeek: undefined }));
    expect(plan([chosen], { preferredDays: ['MON', 'THU'] }).cycles[0].eligibleDates.slice(0, 2)).toEqual(['2027-01-04', '2027-01-07']);
    expect(() => plan([chosen], { preferredDays: ['MON'] })).toThrow('needs exactly 2 service day(s)');
  });

  it('offers evenly spread day selections first, and none when the package decides', () => {
    const options = serviceDayOptions([service(rule({ daysOfWeek: undefined }))], ['MON', 'TUE', 'THU']);
    expect(options).toEqual([['MON', 'THU'], ['TUE', 'THU'], ['MON', 'TUE']]);
    expect(serviceDayOptions([service(rule())], ['TUE', 'FRI'])).toEqual([['TUE', 'FRI']]);
  });

  it('places visits only on rule dates and keeps one crew for the customer when one can do it all', () => {
    const recurrence = plan([service(rule())], { autoRenew: false });
    const dates = recurrence.cycles[0].eligibleDates;
    // crew-a is the tighter fit on the first date only; crew-b is free throughout.
    const buckets = [bucket(dates[0], 'crew-a', 20), ...dates.map((date) => bucket(date, 'crew-b')), bucket('2027-01-06', 'crew-b')];
    const input = {
      capacityPoolId: 'pool-1', offeringId: 'offering-1', visitWindow: { allDay: true }, recurrence, buckets, coverageThrough: '2027-01-31',
    };
    const greedy = planAllocations(input);
    const best = planWithFewestCrews(input);
    expect(greedy.ok && greedy.distinctCrewCount).toBe(2);
    expect(best.ok && best.occurrences.map((item) => item.serviceDate)).toEqual(dates);
    expect(best.ok && best.distinctCrewCount).toBe(1);
  });

  it('gives later washes to the crew that already serves the customer, and to another only when it is full', () => {
    const recurrence = plan([service(rule())], { autoRenew: false });
    const dates = recurrence.cycles[0].eligibleDates;
    // The new crew is the tighter fit every day; the known crew has no room on the last one.
    const buckets = [...dates.map((date) => bucket(date, 'crew-new', 20)), ...dates.slice(0, -1).map((date) => bucket(date, 'crew-known'))];
    const result = planAllocations({
      capacityPoolId: 'pool-1', offeringId: 'offering-1', visitWindow: { allDay: true }, recurrence, buckets,
      coverageThrough: '2027-01-31', preferredCrewIds: ['crew-known'],
    });
    expect(result.ok && result.occurrences.map((item) => item.crewId)).toEqual([...dates.slice(0, -1).map(() => 'crew-known'), 'crew-new']);
  });

  it('identifies a wash by plan, service and planned date', () => {
    const id = occurrenceIdFor('plan-1', 'exterior', '2027-01-05');
    expect(occurrenceIdFor('plan-1', 'exterior', '2027-01-05')).toBe(id);
    expect(occurrenceIdFor('plan-1', 'exterior', '2027-01-08')).not.toBe(id);
  });
});
