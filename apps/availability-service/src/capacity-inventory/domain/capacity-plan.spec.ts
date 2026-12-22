import { productiveCrewDayMinutes, resolveCrewDaySchedules } from '@api-hub/event-platform';

import { buildSupply } from '../testing/supply-fixtures.test-helper';
import {
  allocateProportionally,
  parseBlockBoundaries,
  planDate,
  sellableCrewMinutes,
  splitAtBoundaries,
  type PoolContribution,
} from './capacity-plan';

const MONDAY = '2027-01-04';
const SATURDAY = '2027-01-09';

function contribution(overrides: Parameters<typeof buildSupply>[0] = {}, cancelled = false): PoolContribution {
  const supply = buildSupply(overrides);
  return { commitmentId: supply.commitmentId, commitmentVersion: supply.commitmentVersion, cancelled, supply };
}

describe('capacity plan', () => {
  it('P2-T05 splits a working day at breaks into non-overlapping crew blocks', () => {
    const plan = planDate([contribution()], MONDAY, []);
    expect(plan.blocks.map((block) => [block.blockId, block.productiveMinutes])).toEqual([
      ['0900-1300', 240],
      ['1400-1700', 180],
    ]);
    expect(plan.blocks.every((block) => block.crewId === 'crew-a')).toBe(true);
    expect(plan.blocks[0].startAt).toBe('2027-01-04T03:30:00.000Z');
  });

  it('P2-T06 applies the buffer conservatively and block sellable sums to the daily sellable', () => {
    const plan = planDate([contribution({ operationalBufferPercent: 15 })], MONDAY, []);
    const productive = plan.blocks.reduce((sum, block) => sum + block.productiveMinutes, 0);
    const sellable = plan.blocks.reduce((sum, block) => sum + block.sellableMinutes, 0);
    expect(productive).toBe(420);
    expect(sellable).toBe(sellableCrewMinutes(420, 15));
    expect(sellable).toBe(357);
    for (const block of plan.blocks) {
      expect(block.sellableMinutes + block.bufferMinutes).toBe(block.productiveMinutes);
      expect(block.bufferMinutes).toBeGreaterThanOrEqual(0);
    }
  });

  it('P2-T07 rounds sellable minutes down so the buffer is never under-applied', () => {
    expect(sellableCrewMinutes(7, 10)).toBe(6);
    expect(sellableCrewMinutes(1, 1)).toBe(0);
    expect(sellableCrewMinutes(420, 0)).toBe(420);
    expect(sellableCrewMinutes(420, 100)).toBe(0);
  });

  it('P2-T08 distributes minutes by largest remainder with ties to the earlier block', () => {
    expect(allocateProportionally(10, [1, 1, 1])).toEqual([4, 3, 3]);
    expect(allocateProportionally(0, [5, 5])).toEqual([0, 0]);
    const shares = allocateProportionally(357, [240, 180]);
    expect(shares.reduce((sum, share) => sum + share, 0)).toBe(357);
    expect(shares[0]).toBeLessThanOrEqual(240);
    expect(shares[1]).toBeLessThanOrEqual(180);
  });

  it('P2-T09 matches the Vendor productive-minute calculation for every crew-day', () => {
    const supply = buildSupply({
      crewIds: ['crew-a', 'crew-b'],
      crewSchedules: [{ crewId: 'crew-b', workingIntervals: [{ startTime: '10:00', endTime: '18:30' }] }],
    });
    const plan = planDate([contribution(supply)], MONDAY, []);
    for (const schedule of resolveCrewDaySchedules(supply, supply.crewIds, MONDAY)) {
      const planned = plan.blocks
        .filter((block) => block.crewId === schedule.crewId)
        .reduce((sum, block) => sum + block.productiveMinutes, 0);
      expect(planned).toBe(productiveCrewDayMinutes(schedule, MONDAY, supply.timezone));
    }
  });

  it('P2-T10 produces no blocks on non-working days and closed exception dates', () => {
    expect(planDate([contribution()], SATURDAY, []).blocks).toEqual([]);
    const closed = contribution({ exceptions: [{ date: MONDAY, workingIntervals: [] }] });
    expect(planDate([closed], MONDAY, []).blocks).toEqual([]);
  });

  it('P2-T11 applies crew-specific exceptions only to the named crew', () => {
    const plan = planDate(
      [
        contribution({
          crewIds: ['crew-a', 'crew-b'],
          exceptions: [{ date: MONDAY, crewIds: ['crew-b'], workingIntervals: [{ startTime: '09:00', endTime: '11:00' }] }],
        }),
      ],
      MONDAY,
      [],
    );
    const minutesFor = (crewId: string) =>
      plan.blocks.filter((block) => block.crewId === crewId).reduce((sum, block) => sum + block.productiveMinutes, 0);
    expect(minutesFor('crew-a')).toBe(420);
    expect(minutesFor('crew-b')).toBe(120);
  });

  it('P2-T12 counts elapsed minutes across DST transitions', () => {
    const springForward = '2027-03-14'; // America/New_York, 02:00 -> 03:00
    const supply = {
      timezone: 'America/New_York',
      workingDays: ['SUNDAY' as const],
      workingIntervals: [{ startTime: '01:00', endTime: '05:00' }],
      breakIntervals: [],
      effectiveFrom: '2027-01-01',
    };
    const plan = planDate([contribution(supply)], springForward, []);
    expect(plan.blocks.reduce((sum, block) => sum + block.productiveMinutes, 0)).toBe(180);

    const fallBack = '2027-11-07';
    const planFall = planDate([contribution(supply)], fallBack, []);
    expect(planFall.blocks.reduce((sum, block) => sum + block.productiveMinutes, 0)).toBe(300);
  });

  it('P2-T13 cuts blocks at configured boundaries and keeps adjacency through productiveIntervalId', () => {
    const plan = planDate([contribution({ breakIntervals: [] })], MONDAY, parseBlockBoundaries('12:00,15:00'));
    expect(plan.blocks.map((block) => block.blockId)).toEqual(['0900-1200', '1200-1500', '1500-1700']);
    expect(new Set(plan.blocks.map((block) => block.productiveIntervalId))).toEqual(new Set(['0900-1700']));
    expect(splitAtBoundaries({ start: 540, end: 600 }, [720])).toEqual([{ start: 540, end: 600 }]);
  });

  it('P2-T14 never double counts a crew contributed by two commitments of one pool', () => {
    const first = contribution({ commitmentId: 'commitment-a', effectiveFrom: '2027-01-01' });
    const second = contribution({
      commitmentId: 'commitment-b',
      effectiveFrom: '2027-01-02',
      workingIntervals: [{ startTime: '12:00', endTime: '19:00' }],
      breakIntervals: [],
    });
    const plan = planDate([second, first], MONDAY, []);
    const total = plan.blocks.reduce((sum, block) => sum + block.productiveMinutes, 0);
    // first: 09-13, 14-17; second (12-19) adds only the unclaimed 13-14 and 17-19
    expect(total).toBe(420 + 60 + 120);
    // Phase 3: every overlapping claim is reported with its interval.
    expect(plan.duplicates).toEqual([
      expect.objectContaining({ commitmentId: 'commitment-b', overlappingCommitmentId: 'commitment-a', crewId: 'crew-a', overlapStartTime: '12:00', overlapEndTime: '13:00' }),
      expect.objectContaining({ commitmentId: 'commitment-b', overlappingCommitmentId: 'commitment-a', crewId: 'crew-a', overlapStartTime: '14:00', overlapEndTime: '17:00' }),
    ]);
    const sorted = [...plan.blocks].sort((left, right) => (left.localStartTime < right.localStartTime ? -1 : 1));
    for (let index = 1; index < sorted.length; index += 1) {
      expect(sorted[index].localStartTime >= sorted[index - 1].localEndTime).toBe(true);
    }
  });

  it('P3-T14 blocks every block of a crew-date with duplicate supply until the overlap is resolved', () => {
    const first = contribution({ commitmentId: 'commitment-a', effectiveFrom: '2027-01-01' });
    const second = contribution({
      commitmentId: 'commitment-b',
      effectiveFrom: '2027-01-02',
      workingIntervals: [{ startTime: '12:00', endTime: '19:00' }],
      breakIntervals: [],
    });
    const plan = planDate([second, first], MONDAY, []);
    expect(plan.blocks.length).toBeGreaterThan(0);
    expect(plan.blocks.every((block) => block.crewId !== 'crew-a' || block.supplyConflict)).toBe(true);
    expect(planDate([first], MONDAY, []).blocks.every((block) => !block.supplyConflict)).toBe(true);
  });

  it('P2-T15 excludes cancelled contributions and dates outside the effective range', () => {
    expect(planDate([contribution({}, true)], MONDAY, []).blocks).toEqual([]);
    expect(planDate([contribution({ effectiveFrom: '2027-02-01' })], MONDAY, []).blocks).toEqual([]);
  });

  it('P2-T16 carries salesBlocked and offering scope onto every block', () => {
    const plan = planDate([contribution({ salesBlocked: true, supportedOfferingIds: ['offering-1', 'offering-2'] })], MONDAY, []);
    expect(plan.blocks.every((block) => block.salesBlocked)).toBe(true);
    expect(plan.blocks[0].supportedOfferingIds).toEqual(['offering-1', 'offering-2']);
  });

  it('rejects malformed boundary configuration', () => {
    expect(() => parseBlockBoundaries('25:00')).toThrow('Invalid capacity block boundary');
    expect(parseBlockBoundaries(' 15:00, 12:00,12:00')).toEqual([720, 900]);
  });
});
