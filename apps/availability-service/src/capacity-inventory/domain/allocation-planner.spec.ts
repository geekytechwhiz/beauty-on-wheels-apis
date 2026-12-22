import { planAllocations, type AllocationPlannerInput } from './allocation-planner';
import type { CapacityBucket } from './capacity-bucket';
import { partitionChunks } from './manifest';
import { planRecurrence } from './recurrence';

function bucket(date: string, crewId: string, start: string, end: string, overrides: Partial<CapacityBucket> = {}): CapacityBucket {
  const sellable = overrides.sellableMinutes ?? 120;
  return {
    capacityPoolId: 'pool-1',
    date,
    crewId,
    blockId: start.replace(':', ''),
    timezone: 'Asia/Kolkata',
    capacityUnit: 'crewMinutes',
    localStartTime: start,
    localEndTime: end,
    startAt: `${date}T00:00:00.000Z`,
    endAt: `${date}T00:00:00.000Z`,
    productiveIntervalId: `${crewId}-am`,
    commitmentId: 'commitment-1',
    commitmentVersion: 1,
    primaryOfferingId: 'offering-1',
    supportedOfferingIds: ['offering-1'],
    productiveMinutes: sellable,
    sellableMinutes: sellable,
    bufferMinutes: 0,
    heldMinutes: 0,
    soldMinutes: 0,
    availableMinutes: sellable,
    deficitMinutes: 0,
    status: 'active',
    blockReasons: [],
    retired: false,
    inventoryRevision: 1,
    version: 1,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const MONDAYS_AND_WEDNESDAYS_JAN = ['2027-01-04', '2027-01-06', '2027-01-11', '2027-01-13', '2027-01-18', '2027-01-20', '2027-01-25', '2027-01-27', '2027-02-01', '2027-02-03'];

function plannerInput(buckets: CapacityBucket[], visitsPerPeriod = 4, durationMinutes = 60): AllocationPlannerInput {
  return {
    capacityPoolId: 'pool-1',
    offeringId: 'offering-1',
    visitWindow: { allDay: false, startTime: '09:00', endTime: '13:00' },
    recurrence: planRecurrence({
      billingPeriod: 'monthly',
      autoRenew: false,
      planningStartDate: '2027-01-04',
      today: '2027-01-04',
      maxFutureStartDays: 0,
      horizonMonths: 1,
      services: [{ serviceId: 'wash', name: 'Wash', visitsPerPeriod, durationMinutes }],
      preferredDays: ['MON', 'WED'],
    }),
    buckets,
    coverageThrough: '2027-02-03',
  };
}

describe('allocation planner', () => {
  it('P3-T07 spreads occurrences evenly across the cycle and stays inside the visit window', () => {
    const buckets = MONDAYS_AND_WEDNESDAYS_JAN.flatMap((date) => [
      bucket(date, 'crew-a', '09:00', '11:00'),
      bucket(date, 'crew-a', '14:00', '16:00'),
    ]);
    const result = planAllocations(plannerInput(buckets));
    if (!result.ok) throw new Error(result.message);
    // 10 eligible dates, 4 visits: ideal indexes floor((j + 0.5) * 10 / 4) = 1, 3, 6, 8.
    expect(result.occurrences.map((occurrence) => occurrence.serviceDate)).toEqual(['2027-01-06', '2027-01-13', '2027-01-25', '2027-02-01']);
    expect(result.occurrences.every((occurrence) => occurrence.parts.every((part) => part.localStartTime === '09:00'))).toBe(true);
    expect(result.distinctCrewCount).toBe(1);
  });

  it('P3-T08 keeps even spacing first, prefers crews already serving the plan, and moves to the nearest date when the ideal one is full', () => {
    const buckets = MONDAYS_AND_WEDNESDAYS_JAN.flatMap((date) => [
      bucket(date, 'crew-a', '09:00', '11:00', date === '2027-01-13' ? { availableMinutes: 30, heldMinutes: 90 } : {}),
      bucket(date, 'crew-b', '09:00', '11:00', date === '2027-01-13' ? { availableMinutes: 30, heldMinutes: 90 } : {}),
    ]);
    const result = planAllocations(plannerInput(buckets));
    if (!result.ok) throw new Error(result.message);
    expect(result.distinctCrewCount).toBe(1);
    expect(result.occurrences.every((occurrence) => occurrence.crewId === 'crew-a')).toBe(true);
    expect(result.occurrences.map((occurrence) => occurrence.serviceDate)).toEqual(['2027-01-06', '2027-01-11', '2027-01-25', '2027-02-01']);
  });

  it('P3-T09 spans contiguous blocks of one crew only when no single block fits, claiming the boundary once', () => {
    const date = '2027-01-04';
    const buckets = [
      bucket(date, 'crew-a', '09:00', '10:00', { sellableMinutes: 60, availableMinutes: 40, heldMinutes: 20 }),
      bucket(date, 'crew-a', '10:00', '11:00', { sellableMinutes: 60 }),
      bucket(date, 'crew-a', '11:00', '12:00', { sellableMinutes: 60 }),
    ];
    const input = plannerInput(buckets, 1, 150);
    input.recurrence.cycles[0].eligibleDates = [date];
    const result = planAllocations(input);
    if (!result.ok) throw new Error(result.message);
    expect(result.occurrences[0].parts.map((part) => [part.blockId, part.crewMinutes, part.spanOut])).toEqual([
      ['0900', 40, true],
      ['1000', 60, true],
      ['1100', 50, false],
    ]);
  });

  it('P3-T10 never splits an occurrence across crews and refuses a boundary another booking already crosses', () => {
    const date = '2027-01-04';
    const input = plannerInput(
      [
        bucket(date, 'crew-a', '09:00', '10:00', { sellableMinutes: 60, spanOutLineId: 'other#1' }),
        bucket(date, 'crew-a', '10:00', '11:00', { sellableMinutes: 60 }),
        bucket(date, 'crew-b', '09:00', '10:00', { sellableMinutes: 60 }),
      ],
      1,
      90,
    );
    input.recurrence.cycles[0].eligibleDates = [date];
    const result = planAllocations(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ALLOCATION_SEARCH_EXHAUSTED');
  });

  it('P3-T11 reports CAPACITY_UNAVAILABLE only with proof and CAPACITY_HORIZON_INSUFFICIENT beyond published coverage', () => {
    const scarce = MONDAYS_AND_WEDNESDAYS_JAN.map((date) => bucket(date, 'crew-a', '09:00', '11:00', { sellableMinutes: 20, availableMinutes: 20 }));
    const unavailable = planAllocations(plannerInput(scarce));
    expect(unavailable).toMatchObject({ ok: false, code: 'CAPACITY_UNAVAILABLE', details: { requiredMinutes: 240, availableMinutes: 200 } });

    const shortCoverage = { ...plannerInput(MONDAYS_AND_WEDNESDAYS_JAN.slice(0, 3).map((date) => bucket(date, 'crew-a', '09:00', '11:00'))), coverageThrough: '2027-01-11' };
    expect(planAllocations(shortCoverage)).toMatchObject({ ok: false, code: 'CAPACITY_HORIZON_INSUFFICIENT' });

    const blocked = MONDAYS_AND_WEDNESDAYS_JAN.map((date) =>
      bucket(date, 'crew-a', '09:00', '11:00', { status: 'salesBlocked', availableMinutes: 0, blockReasons: ['supplyConflict'] }),
    );
    expect(planAllocations(plannerInput(blocked))).toMatchObject({ ok: false, code: 'CAPACITY_UNAVAILABLE' });

    const wrongOffering = MONDAYS_AND_WEDNESDAYS_JAN.map((date) =>
      bucket(date, 'crew-a', '09:00', '11:00', { primaryOfferingId: 'offering-2', supportedOfferingIds: ['offering-2'] }),
    );
    expect(planAllocations(plannerInput(wrongOffering))).toMatchObject({ ok: false, code: 'CAPACITY_UNAVAILABLE' });
  });

  it('P3-T12 is deterministic for identical inputs', () => {
    const buckets = MONDAYS_AND_WEDNESDAYS_JAN.flatMap((date) => [bucket(date, 'crew-b', '09:00', '11:00'), bucket(date, 'crew-a', '09:00', '11:00')]);
    expect(planAllocations(plannerInput(buckets))).toEqual(planAllocations(plannerInput([...buckets].reverse())));
  });
});

describe('chunk partitioning', () => {
  it('P3-T13 keeps allocations of one bucket in one chunk and respects the write limit', () => {
    const refs = Array.from({ length: 10 }, (_, index) => ({
      ordinal: index + 1,
      part: 0,
      capacityPoolId: 'pool-1',
      date: `2027-01-${String(4 + Math.floor(index / 2)).padStart(2, '0')}`,
      crewId: 'crew-a',
      blockId: '0900',
    }));
    const chunks = partitionChunks(refs, 6)!;
    for (let index = 0; index < refs.length; index += 2) {
      expect(chunks.get(`${refs[index].ordinal}#0`)).toBe(chunks.get(`${refs[index + 1].ordinal}#0`));
    }
    const sizes = new Map<number, number>();
    for (const chunk of chunks.values()) sizes.set(chunk, (sizes.get(chunk) ?? 0) + 1);
    expect([...sizes.values()].every((count) => count / 2 + count <= 6)).toBe(true);
    expect(partitionChunks(refs.map((ref) => ({ ...ref, date: '2027-01-04' })), 6)).toBeNull();
  });
});
