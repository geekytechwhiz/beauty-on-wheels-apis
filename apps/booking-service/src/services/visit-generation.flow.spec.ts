/**
 * Rolling visit generation against DynamoDB Local: real repositories, leases and transactions.
 *
 *   BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest visit-generation.flow
 */
import type { PackageVisitRecord } from '../types/package-visit.types';
import { createLocalTable, createWorld, useLocalTable, type World } from './rolling-plan.test-helper';

const { endpoint, table } = useLocalTable('booking-rolling');
const describeLocal = endpoint ? describe : describe.skip;
jest.setTimeout(60_000);

/** 1 January 2027 is a Friday. */
const BOUGHT = '2027-01-01T01:30:00.000Z';
const JANUARY = ['01', '05', '08', '12', '15', '19', '22', '26', '29'].map((day) => `2027-01-${day}`);
const dates = (visits: PackageVisitRecord[]) => visits.map((visit) => visit.scheduleStartDate).sort();
const open = (visits: PackageVisitRecord[]) => visits.filter((visit) => visit.status === 'SCHEDULED');

describeLocal('Rolling visit generation on DynamoDB Local', () => {
  let world: World;
  beforeAll(() => createLocalTable(endpoint!, table));
  beforeEach(async () => { world = await createWorld({ now: BOUGHT }); });
  afterEach(() => {
    const balances = world.availability.balances();
    expect([balances.bucketSold, balances.bucketRenewal]).toEqual([balances.sold, balances.renewal]);
  });

  describe('purchase', () => {
    it('RG-01 reserves six billing cycles and writes only the visits of the next 30 days', async () => {
      const plan = await world.buy();
      const visits = await world.visits(plan.planId);
      expect(dates(visits)).toEqual(JANUARY);
      expect(visits.every((visit) => visit.entitlementStatus === 'paid' && visit.allocatedCrewId === 'crew-1' && visit.crewAssignment?.crewId === 'crew-1')).toBe(true);
      expect(visits[0]).toMatchObject({ planScheduleId: `SCH-${plan.planId}`, scheduleVersion: 1, originalOccurrenceDate: '2027-01-01', reservationId: plan.capacityReservationId });
      expect(await world.availability.listAllocations(plan.capacityReservationId!)).toHaveLength(52);
      expect(plan).toMatchObject({
        generationStrategy: 'rollingGenerationV2', visitGeneratedThroughDate: '2027-01-30', billingCycleCount: 6,
        visitProgress: { totalVisits: 9, scheduledVisits: 9 },
      });
      expect(plan.billingCycles![0]).toMatchObject({ startDate: '2027-01-01', endDateExclusive: '2027-02-01', visitsByService: { 'exterior-wash': 9 } });
    });

    it('RG-02 keeps an immutable copy of the rules bought', async () => {
      const plan = await world.buy();
      expect(await world.schedules.listRevisions(plan.planId)).toEqual([expect.objectContaining({
        version: 1, reason: 'purchase', preferredDays: ['TUE', 'FRI'], packageVersion: 3,
        services: [expect.objectContaining({ serviceId: 'exterior-wash', recurrence: expect.objectContaining({ entitlementPolicy: 'everyOccurrence' }) })],
      })]);
    });

    it('RG-03 stays with the old behaviour outside the configured communities', async () => {
      world.configure({ ROLLING_GENERATION_COMMUNITIES: 'community-2' });
      const plan = await world.buy();
      expect(plan.generationStrategy).toBeUndefined();
      expect(await world.visits(plan.planId)).toHaveLength(52);
      expect(await world.schedules.getSchedule(plan.planId)).toBeNull();
    });
  });

  describe('rolling on', () => {
    it('RG-10 creates 2 February on the day it enters the horizon and never January again', async () => {
      const plan = await world.buy();
      const january = await world.visits(plan.planId);
      expect(await world.schedules.getSchedule(plan.planId)).toMatchObject({ generatedThroughDate: '2027-01-30', nextGenerationAt: '2027-01-03T18:30:00.000Z' });
      world.at('2027-01-03T18:29:00.000Z');
      expect(await world.generation.dispatchDue()).toMatchObject({ dispatched: 0 });
      world.at('2027-01-03T18:31:00.000Z');
      await world.workers();
      const visits = await world.visits(plan.planId);
      expect(dates(visits)).toEqual([...JANUARY, '2027-02-02']);
      expect(visits.find((visit) => visit.scheduleStartDate === '2027-02-02')).toMatchObject({ entitlementStatus: 'renewalReserved', billingCycle: 2, scheduleVersion: 1 });
      expect(visits.filter((visit) => visit.billingCycle === 1)).toEqual(january);
      // Nothing new on a repeat.
      expect(await world.generation.run(plan.planId)).toEqual({ status: 'done', created: 0, updated: 0 });
    });

    it('RG-11 catches up in one run after the worker was down for weeks', async () => {
      const plan = await world.buy();
      world.at('2027-02-20T06:00:00.000Z');
      expect(await world.generation.run(plan.planId)).toMatchObject({ created: 14 });
      const february = (await world.visits(plan.planId)).filter((visit) => visit.scheduleStartDate! >= '2027-02-01');
      expect(dates(february)[0]).toBe('2027-02-02');
      expect(dates(february).pop()).toBe('2027-03-19');
    });

    it('RG-12 twelve workers at once write each visit once', async () => {
      const plan = await world.buy();
      world.at('2027-01-20T06:00:00.000Z');
      const results = await Promise.all(Array.from({ length: 12 }, () => world.generation.run(plan.planId)));
      expect(results.reduce((sum, result) => sum + result.created, 0)).toBe(5);
      const visits = await world.visits(plan.planId);
      expect(new Set(visits.map((visit) => visit.occurrenceId)).size).toBe(visits.length);
      expect(visits).toHaveLength(14);
      expect((await world.schedules.getSchedule(plan.planId))!.leaseToken).toBeUndefined();
    });

    it('RG-13 a crash after the visits were stored but before the cursor moved is finished by the next run', async () => {
      const plan = await world.buy();
      world.at('2027-01-20T06:00:00.000Z');
      const commit = jest.spyOn(world.schedules, 'commit').mockRejectedValue(new Error('process died'));
      await expect(world.generation.run(plan.planId)).rejects.toThrow('process died');
      commit.mockRestore();
      expect(await world.schedules.getSchedule(plan.planId)).toMatchObject({ generatedThroughDate: '2027-01-30', leaseToken: expect.any(String) });
      expect(await world.visits(plan.planId)).toHaveLength(14);
      // The dead worker's lease holds others back until it expires.
      expect(await world.generation.run(plan.planId)).toMatchObject({ status: 'busy' });
      world.at('2027-01-20T06:02:00.000Z');
      expect(await world.generation.run(plan.planId)).toMatchObject({ status: 'done', created: 0 });
      expect(await world.schedules.getSchedule(plan.planId)).toMatchObject({ generatedThroughDate: '2027-02-18' });
    });

    it('RG-14 a worker that lost its lease can write nothing', async () => {
      const plan = await world.buy();
      world.at('2027-01-20T06:00:00.000Z');
      await world.schedules.acquire(plan.planId, 'slow-worker', '2027-01-20T06:00:00.000Z', '2027-01-20T06:01:00.000Z');
      world.at('2027-01-20T06:01:30.000Z');
      await world.generation.run(plan.planId);
      const visit = (await world.visits(plan.planId))[0];
      await expect(world.schedules.applyVisits({ planId: plan.planId, leaseToken: 'slow-worker', update: [{ next: { ...visit, version: 2 }, expectedVersion: 1 }] })).rejects.toThrow();
    });

    it('RG-15 keeps trying with growing pauses while Availability is down, and tells operations after three failures', async () => {
      const plan = await world.buy();
      world.at('2027-01-20T06:00:00.000Z');
      world.availability.allocationFaults = 3;
      for (const [failures, minutes] of [[1, 1], [2, 2], [3, 4]]) {
        await expect(world.generation.run(plan.planId)).rejects.toThrow();
        expect(await world.schedules.getSchedule(plan.planId)).toMatchObject({
          failures, generatedThroughDate: '2027-01-30', nextGenerationAt: new Date(world.clock.now.getTime() + minutes * 60_000).toISOString(),
        });
      }
      expect(await world.schedules.getException(plan.planId, 'generationFailed')).toMatchObject({ status: 'open', affectedFromDate: '2027-01-31' });
      expect(await world.generation.run(plan.planId)).toMatchObject({ created: 5 });
      expect(await world.schedules.getException(plan.planId, 'generationFailed')).toMatchObject({ status: 'resolved' });
      expect((await world.schedules.getSchedule(plan.planId))!.failures).toBeUndefined();
    });

    it('RG-16 later package edits change nothing for this customer', async () => {
      const plan = await world.buy();
      Object.assign(world.availability.shape, { days: ['MON'] });
      world.at('2027-01-20T06:00:00.000Z');
      await world.generation.run(plan.planId);
      expect(dates((await world.visits(plan.planId)).slice(9))).toEqual(['2027-02-02', '2027-02-05', '2027-02-09', '2027-02-12', '2027-02-16']);
    });
  });

  describe('agreeing with the reservation', () => {
    async function change(planId: string, date: string, patch: Partial<PackageVisitRecord>) {
      const visit = (await world.visits(planId)).find((item) => item.scheduleStartDate === date)!;
      await world.checkoutStore.saveVisitsWithPlan({ visits: [{ next: { ...visit, ...patch, version: visit.version + 1 }, expectedVersion: visit.version }] });
      return visit;
    }

    it('RG-20 a visit moved to another day keeps its identity; its old day is never filled again', async () => {
      const plan = await world.buy();
      const moved = await change(plan.planId, '2027-01-12', { scheduleStartDate: '2027-01-13', scheduleEndDate: '2027-01-13', serviceDate: '2027-01-13' });
      const allocation = world.availability.allocations.get(plan.capacityReservationId!)!.find((item) => item.occurrenceId === moved.occurrenceId)!;
      Object.assign(allocation, { date: '2027-01-13', serviceDate: '2027-01-13' });
      expect(await world.generation.run(plan.planId)).toMatchObject({ created: 0, updated: 0 });
      const visits = await world.visits(plan.planId);
      expect(visits).toHaveLength(9);
      expect(visits.find((visit) => visit.visitId === moved.visitId)).toMatchObject({ scheduleStartDate: '2027-01-13', originalOccurrenceDate: '2027-01-12' });
      expect(dates(visits)).not.toContain('2027-01-12');
    });

    it('RG-21 a cancelled visit is not created again', async () => {
      const plan = await world.buy();
      await change(plan.planId, '2027-01-19', { status: 'CANCELLED' });
      expect(await world.generation.run(plan.planId)).toMatchObject({ created: 0 });
      expect(open(await world.visits(plan.planId))).toHaveLength(8);
    });

    it('RG-22 follows Availability when it moved a wash to another crew', async () => {
      const plan = await world.buy();
      const allocation = world.availability.allocations.get(plan.capacityReservationId!)!.find((item) => item.date === '2027-01-22')!;
      allocation.crewId = 'crew-2';
      expect(await world.generation.run(plan.planId)).toMatchObject({ created: 0, updated: 1 });
      expect((await world.visits(plan.planId)).find((visit) => visit.scheduleStartDate === '2027-01-22')).toMatchObject({ allocatedCrewId: 'crew-2', crewAssignment: { crewId: 'crew-2' } });
    });

    it('RG-23 reports a visit nobody can explain, changes nothing about it, and closes the report when it is right again', async () => {
      const plan = await world.buy();
      await change(plan.planId, '2027-01-15', { scheduleStartDate: '2027-01-16', scheduleEndDate: '2027-01-16', serviceDate: '2027-01-16' });
      await world.generation.run(plan.planId);
      expect(await world.schedules.getException(plan.planId, 'visitMismatch')).toMatchObject({ status: 'open', affectedFromDate: '2027-01-16', occurrences: 1 });
      expect(dates(await world.visits(plan.planId))).toContain('2027-01-16');
      expect((await world.schedules.listVendorExceptions('vendor-1', 50)).items.map((item) => item.planId)).toContain(plan.planId);
      await change(plan.planId, '2027-01-16', { scheduleStartDate: '2027-01-15', scheduleEndDate: '2027-01-15', serviceDate: '2027-01-15' });
      await world.generation.run(plan.planId);
      expect(await world.schedules.getException(plan.planId, 'visitMismatch')).toMatchObject({ status: 'resolved' });
      expect((await world.schedules.listVendorExceptions('vendor-1', 50)).items.map((item) => item.planId)).not.toContain(plan.planId);
    });
  });

  describe('renewal', () => {
    it('RG-30 paying the next cycle makes its visits executable without replacing them, and later ones start paid', async () => {
      const plan = await world.buy();
      world.at('2027-01-29T18:30:00.000Z');
      await world.workers();
      const before = (await world.visits(plan.planId)).filter((visit) => visit.billingCycle === 2);
      expect(before).toHaveLength(8);
      expect(before.every((visit) => visit.entitlementStatus === 'renewalReserved')).toBe(true);
      expect((await world.renew(plan.planId)).checkoutState).toBe('completed');
      const after = (await world.visits(plan.planId)).filter((visit) => visit.billingCycle === 2);
      expect(after.map((visit) => [visit.visitId, visit.allocatedCrewId, visit.entitlementStatus])).toEqual(before.map((visit) => [visit.visitId, visit.allocatedCrewId, 'paid']));
      expect(await world.plan(plan.planId)).toMatchObject({ paidBillingCycles: [1, 2], visitProgress: { totalVisits: 17 } });
    });

    it('RG-31 a missed renewal gives every unpaid cycle back and creates nothing more', async () => {
      const plan = await world.buy();
      world.at('2027-01-29T18:30:00.000Z');
      await world.workers();
      world.at('2027-02-03T18:30:00.000Z');
      await world.workers();
      const visits = await world.visits(plan.planId);
      expect(visits.filter((visit) => visit.billingCycle === 2).every((visit) => visit.status === 'CANCELLED' && visit.entitlementStatus === 'released')).toBe(true);
      expect(visits.filter((visit) => visit.billingCycle === 1)).toHaveLength(9);
      expect(world.availability.balances()).toMatchObject({ sold: 90, renewal: 0 });
      expect(await world.plan(plan.planId)).toMatchObject({ autoRenew: false, visitProgress: { totalVisits: 9 } });
      expect((await world.schedules.getSchedule(plan.planId))!.nextGenerationAt).toBeUndefined();
    });

    it('RG-32 turning auto-renewal off keeps every wash already paid for', async () => {
      world = await createWorld({ now: '2027-01-04T01:30:00.000Z' });
      const plan = await world.buy();
      expect(dates(await world.visits(plan.planId))).toHaveLength(9);
      const updated = await world.checkout.disableAutoRenew(plan);
      expect(updated.autoRenew).toBe(false);
      world.at('2027-01-20T01:30:00.000Z');
      await world.workers();
      expect(open(await world.visits(plan.planId)).every((visit) => visit.billingCycle === 1)).toBe(true);
      expect(world.availability.renewal).toBe(0);
    });

    it('RG-33 reserving a new cycle writes no visits until they are due', async () => {
      const plan = await world.buy();
      world.at('2027-02-01T06:00:00.000Z');
      await world.renew(plan.planId);
      world.availability.extendable = 1;
      await world.workers();
      const extended = await world.plan(plan.planId);
      expect(extended).toMatchObject({ billingCycleCount: 7 });
      expect(extended.billingCycles![6]).toMatchObject({ billingCycle: 7, startDate: '2027-07-01', visitsByService: { 'exterior-wash': 9 } });
      expect(dates(await world.visits(plan.planId)).pop()).toBe('2027-03-02');
    });

    it('RG-34 no crew for a later cycle: nothing is taken away, operations are told which dates, and it is retried daily', async () => {
      const plan = await world.buy();
      world.at('2027-02-01T06:00:00.000Z');
      await world.renew(plan.planId);
      world.availability.extendBlocked = { code: 'CAPACITY_UNAVAILABLE', message: 'full', billingCycle: 7, startDate: '2027-07-01', endDateExclusive: '2027-08-01' };
      await world.workers();
      expect(await world.schedules.getException(plan.planId, 'coverageMissing')).toMatchObject({ status: 'open', affectedFromDate: '2027-07-01' });
      expect(await world.plan(plan.planId)).toMatchObject({ autoRenew: true, billingCycleCount: 6 });
      expect(await world.checkoutStore.getHorizon(plan.planId)).toMatchObject({ nextActionAt: '2027-02-01T18:30:00.000Z' });
      world.availability.extendBlocked = undefined;
      world.availability.extendable = 1;
      world.at('2027-02-01T18:31:00.000Z');
      await world.workers();
      expect(await world.schedules.getException(plan.planId, 'coverageMissing')).toMatchObject({ status: 'resolved' });
      expect(await world.plan(plan.planId)).toMatchObject({ billingCycleCount: 7 });
    });
  });

  describe('without an end', () => {
    it('RG-50 a plan renewed month after month runs on past its first six months and past the year', async () => {
      const plan = await world.buy();
      for (let month = 2; month <= 14; month += 1) {
        const first = new Date(Date.UTC(2027, month - 1, 1, 6));
        world.at(new Date(first.getTime() - 2 * 86_400_000).toISOString());
        await world.workers();
        expect((await world.renew(plan.planId)).checkoutState).toBe('completed');
        world.at(first.toISOString());
        world.availability.extendable = 1;
        await world.workers();
      }
      const current = await world.plan(plan.planId);
      expect(current).toMatchObject({ autoRenew: true, billingCycleCount: 19 });
      expect(current.paidBillingCycles).toHaveLength(14);
      const visits = await world.visits(plan.planId);
      const stored = dates(visits);
      // Every Tuesday and Friday from 1 January 2027 to 1 March 2028, the leap day passed on the way.
      const expected = [];
      for (let day = Date.UTC(2027, 0, 1); day <= Date.UTC(2028, 2, 1); day += 86_400_000) {
        if ([2, 5].includes(new Date(day).getUTCDay())) expected.push(new Date(day).toISOString().slice(0, 10));
      }
      expect(stored).toEqual(expected);
      expect(visits.filter((visit) => visit.entitlementStatus !== 'paid').map((visit) => visit.scheduleStartDate)).toEqual(expected.filter((date) => date >= '2028-03-01'));
    });

    it('RG-51 lists the reserved dates after the stored ones, and marks what is not paid', async () => {
      const plan = await world.buy();
      const { PackageVisitsService } = await import('./package-visits.service');
      const none = {} as never;
      const service = new PackageVisitsService(world.plans, none, none, none, undefined, none, none, undefined, () => world.capacity);
      const ask = (query: Record<string, string>, userId = plan.customerId) => service.list({
        pathParameters: { planId: plan.planId }, queryStringParameters: query, event: { headers: {} }, context: { authContext: { userId, roles: [], permissions: [], claims: {} } },
      } as never);
      expect((await ask({})).projected).toBeUndefined();
      expect((await ask({ includeProjected: 'true', limit: '5' })).projected).toBeUndefined();
      const page = await ask({ includeProjected: 'true' });
      expect(page.items).toHaveLength(9);
      expect(page.items[0]).toMatchObject({ paymentEligibility: 'covered' });
      expect(page.projected).toHaveLength(43);
      expect(page.projected![0]).toEqual({
        projected: true, occurrenceId: expect.any(String), serviceId: 'exterior-wash', serviceName: 'Exterior wash', serviceDate: '2027-02-02',
        durationMinutes: 10, billingCycle: 2, paymentEligibility: 'pendingRenewal',
      });
      await expect(ask({ includeProjected: 'true' }, 'somebody-else')).rejects.toMatchObject({ statusCode: 403 });
    });
  });

  describe('dispatcher', () => {
    it('RG-40 hands each due plan to the queue once, even with two dispatchers, and brings it back if the message is lost', async () => {
      world.configure({ VISIT_GENERATION_QUEUE_URL: 'https://queue.test' });
      const bought: Array<{ planId: string }> = [];
      for (let i = 0; i < 5; i += 1) bought.push(await world.buy());
      world.at('2027-01-03T18:31:00.000Z');
      await Promise.all([world.generation.dispatchDue(), world.generation.dispatchDue()]);
      const mine = () => world.sent.filter((message) => bought.some((plan) => plan.planId === message.planId));
      expect(mine().map((message) => message.planId).sort()).toEqual(bought.map((plan) => plan.planId).sort());
      expect(Object.keys(mine()[0]).sort()).toEqual(['correlationId', 'dueAt', 'planId', 'schemaVersion']);
      await world.generation.run(bought[0].planId);
      world.at('2027-01-03T18:50:00.000Z');
      world.sent.length = 0;
      await world.generation.dispatchDue();
      expect(mine().map((message) => message.planId).sort()).toEqual(bought.slice(1).map((plan) => plan.planId).sort());
    });
  });
});
