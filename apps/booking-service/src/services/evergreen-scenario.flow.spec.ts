/**
 * The end-to-end business scenario of the evergreen brief, section 28: Booking and Availability run
 * their real code in one process against DynamoDB Local. Catalog's answer and Razorpay are stand-ins.
 *
 *   BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest evergreen-scenario
 */
import type { PackageVisitRecord } from '../types/package-visit.types';
import type { createRealAvailability } from './real-availability.test-helper';
import { createLocalTable, createWorld, useLocalTable, type World } from './rolling-plan.test-helper';

const { endpoint, table } = useLocalTable('booking-scenario');
const describeLocal = endpoint ? describe : describe.skip;
jest.setTimeout(120_000);

const RULE = { frequency: 'weekly', interval: 1, visitsPerWeek: 2, daysOfWeek: ['TUE', 'FRI'], entitlementPolicy: 'everyOccurrence' };
const EXTERIOR = { serviceId: 'exterior-wash', name: 'Exterior wash', categoryId: 'car-wash', visitsPerPeriod: 8, durationMinutes: 10, recurrence: RULE };
const JANUARY = ['01', '05', '08', '12', '15', '19', '22', '26', '29'].map((day) => `2027-01-${day}`);
const dates = (visits: PackageVisitRecord[]) => visits.map((visit) => visit.scheduleStartDate).sort();
const open = (visits: PackageVisitRecord[]) => visits.filter((visit) => visit.status === 'SCHEDULED');
const inCommunity = (communityId: string) => ({ location: { fulfilmentType: 'community' as const, communityId } });

/** What must hold after every step: Booking's visits and Availability's books tell the same story. */
async function expectAgreement(world: World, availability: Awaited<ReturnType<typeof createRealAvailability>>, planIds: string[], pools: string[]) {
  for (const planId of planIds) {
    const plan = await world.plan(planId);
    const allocations = new Map((await world.capacity.listAllocations(plan.capacityReservationId!)).map((item) => [item.occurrenceId, item]));
    const visits = await world.visits(planId);
    expect(new Set(visits.map((visit) => visit.occurrenceId)).size).toBe(visits.length);
    for (const visit of open(visits)) {
      expect(allocations.get(visit.occurrenceId!)).toMatchObject({ date: visit.scheduleStartDate, crewId: visit.crewAssignment!.crewId, billingCycle: visit.billingCycle });
      expect(allocations.get(visit.occurrenceId!)!.status).not.toBe('released');
    }
    expect(await availability.audit.auditReservation(plan.capacityReservationId!)).toEqual([]);
  }
  for (const capacityPoolId of pools) {
    for (const [fromDate, toDate] of [['2027-01-01', '2027-02-28'], ['2027-03-01', '2027-04-30'], ['2027-05-01', '2027-06-30']]) {
      expect((await availability.audit.auditPool({ capacityPoolId, fromDate, toDate })).drift).toEqual([]);
    }
  }
}

describeLocal('Evergreen exterior wash, Tuesday and Friday, paid monthly', () => {
  let world: World;
  let availability: Awaited<ReturnType<typeof createRealAvailability>>;
  beforeAll(() => createLocalTable(endpoint!, table));

  async function start(services: Array<Record<string, unknown>> = [EXTERIOR]) {
    const helper = await import('./real-availability.test-helper');
    const clock = { now: new Date('2027-01-01T00:30:00.000Z') };
    availability = await helper.createRealAvailability({ now: () => clock.now }, () => services);
    world = await createWorld({ now: clock.now.toISOString(), days: ['TUE', 'FRI'], capacity: () => availability.gateway });
    // One clock for both services.
    world.at = (iso) => { clock.now = new Date(iso); world.clock.now = clock.now; };
  }

  it('SC-01 to SC-25, with a second community beside it', async () => {
    await start();
    const lake = `lake-${Date.now()}`;
    const hill = `hill-${Date.now()}`;
    // 7 to 9: one team of two in each community, both working 06:00 to 09:00; nobody is in both teams.
    const pools = [
      await availability.commit({ communityId: lake, crewId: 'crew-lake', staffIds: ['asha', 'binu'] }),
      await availability.commit({ communityId: hill, crewId: 'crew-hill', staffIds: ['cyril', 'devi'] }),
    ];

    // 10 to 12: ten purchases at once.
    const ten = await Promise.all(Array.from({ length: 10 }, () => world.buy(inCommunity(lake))));
    for (const plan of ten) {
      expect(dates(await world.visits(plan.planId))).toEqual(JANUARY);
      const allocations = await world.capacity.listAllocations(plan.capacityReservationId!);
      expect(new Set(allocations.map((item) => new Date(`${item.date}T00:00:00Z`).getUTCDay()))).toEqual(new Set([2, 5]));
      expect(allocations).toHaveLength(52);
      expect(plan.billingCycleCount).toBe(6);
    }

    // 13 to 15: the eleventh gets the same crew without anybody assigning it.
    const eleventh = await world.buy(inCommunity(lake));
    expect((await world.visits(eleventh.planId)).every((visit) => visit.crewAssignment?.crewId === 'crew-lake' && visit.crewAssignment.assignedBy === 'capacityAllocation')).toBe(true);

    // The second community at the same hour is served by the other crew.
    const neighbour = await world.buy(inCommunity(hill));
    expect((await world.visits(neighbour.planId)).every((visit) => visit.crewAssignment?.crewId === 'crew-hill')).toBe(true);

    const all = [...ten, eleventh, neighbour].map((plan) => plan.planId);
    await expectAgreement(world, availability, all, pools);

    // 16: the manager's day and the outlook.
    const { PartnerManagerReadService } = await import('./partner-manager-read.service');
    const owner = { getOperationalAccess: jest.fn(async (userId: string) => (userId === 'owner-1' ? { role: 'owner', vendorId: 'vendor-1', active: true } : { role: 'none', active: false })) };
    const manager = new PartnerManagerReadService(world.plans, { listVendorIssues: async () => [] } as never, owner as never, () => world.clock.now, () => world.schedules, () => 14);
    const actor = { userId: 'owner-1', vendorId: 'vendor-1', roles: ['manager'], permissions: [], correlationId: 'c' };
    const outlook = await manager.read({ actor, action: 'outlook', query: { date: '2027-01-05' } }) as { days: Array<{ date: string; visits: number; minutes: number; groups: unknown[] }> };
    expect(outlook.days).toHaveLength(14);
    expect(outlook.days[0]).toMatchObject({
      date: '2027-01-05', visits: 12, minutes: 120, unassignedVisits: 0,
      groups: [{ communityId: hill, crewId: 'crew-hill', visits: 1 }, { communityId: lake, crewId: 'crew-lake', visits: 11, minutes: 110 }],
    });
    const capacity = await availability.overview.getOverview({ vendorId: 'vendor-1', communityId: lake, fromDate: '2027-01-05', toDate: '2027-01-05' });
    expect(capacity.dates[0]).toMatchObject({ sellableMinutes: 288, soldMinutes: 110, availableMinutes: 178 });
    await expect(manager.read({ actor: { ...actor, userId: 'stranger' }, action: 'outlook', query: {} })).rejects.toMatchObject({ statusCode: 403 });

    // 18: February appears as it comes near, unpaid.
    world.at('2027-01-20T06:00:00.000Z');
    await world.workers();
    const first = ten[0].planId;
    const before = await world.visits(first);
    expect(dates(before).filter((date) => date! >= '2027-02-01')).toEqual(['2027-02-02', '2027-02-05', '2027-02-09', '2027-02-12', '2027-02-16']);
    expect(before.filter((visit) => visit.billingCycle === 2).every((visit) => visit.entitlementStatus === 'renewalReserved' && visit.crewAssignment?.crewId === 'crew-lake')).toBe(true);

    // 21 to 23: one customer stops renewing and keeps January.
    const leaving = ten[1].planId;
    expect((await world.checkout.disableAutoRenew(await world.plan(leaving))).autoRenew).toBe(false);
    expect(open(await world.visits(leaving)).every((visit) => visit.billingCycle === 1)).toBe(true);
    expect(dates(open(await world.visits(leaving)))).toEqual(JANUARY);
    expect((await world.capacity.listAllocations((await world.plan(leaving)).capacityReservationId!)).filter((item) => item.status !== 'released')).toHaveLength(9);

    // 20: paying February turns the same visits into executable ones.
    world.at('2027-01-29T18:31:00.000Z');
    await world.workers();
    const reserved = (await world.visits(first)).filter((visit) => visit.billingCycle === 2);
    for (const planId of all.filter((id) => id !== leaving)) expect((await world.renew(planId)).checkoutState).toBe('completed');
    const paid = (await world.visits(first)).filter((visit) => visit.billingCycle === 2);
    expect(paid.map((visit) => [visit.visitId, visit.scheduleStartDate, visit.entitlementStatus])).toEqual(reserved.map((visit) => [visit.visitId, visit.scheduleStartDate, 'paid']));

    // 19: once February runs, inventory and reservations reach July.
    world.at('2027-02-02T06:00:00.000Z');
    await availability.extendInventory();
    await world.workers();
    const extended = await world.plan(first);
    expect(extended.billingCycleCount).toBe(7);
    expect(extended.billingCycles![6]).toMatchObject({ billingCycle: 7, startDate: '2027-07-01' });
    expect(await world.checkoutStore.getRenewal(first, 3)).toMatchObject({ status: 'scheduled' });

    // 24 and 25: nothing beyond the end for the one who left, and history is untouched.
    world.at('2027-02-20T06:00:00.000Z');
    await world.workers();
    expect(open(await world.visits(leaving)).filter((visit) => visit.scheduleStartDate! >= '2027-02-01')).toHaveLength(0);
    expect((await world.plan(leaving)).visitProgress).toMatchObject({ totalVisits: 9 });
    expect((await world.visits(first)).filter((visit) => visit.billingCycle === 1)).toEqual(before.filter((visit) => visit.billingCycle === 1));
    await expectAgreement(world, availability, all, pools);
  });

  it('SC-30 buyers in a rush never oversell the crew, and the refused ones are not charged', async () => {
    await start();
    const communityId = `rush-${Date.now()}`;
    const pool = await availability.commit({ communityId, crewId: 'crew-rush', staffIds: ['eldho', 'fathima'] });
    const results = await Promise.allSettled(Array.from({ length: 34 }, () => world.buy(inCommunity(communityId))));
    const sold = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value.planId] : []));
    // Two people for three hours at 80% are 288 minutes: 28 cars a day. Buyers who block each other half way
    // are all refused and give their part back, so a rush may sell fewer at first, never more.
    expect(sold.length).toBeGreaterThan(0);
    expect(sold.length).toBeLessThanOrEqual(28);
    expect(world.razorpay.orders.size).toBe(sold.length);
    // Whoever comes back finds the rest.
    while (sold.length < 28) sold.push((await world.buy(inCommunity(communityId))).planId);
    await expect(world.buy(inCommunity(communityId))).rejects.toMatchObject({ code: 'CAPACITY_UNAVAILABLE' });
    await expectAgreement(world, availability, sold, [pool]);
  });

  it('SC-31 a cancelled plan makes room for somebody else', async () => {
    await start();
    const communityId = `room-${Date.now()}`;
    const pool = await availability.commit({ communityId, crewId: 'crew-room', staffIds: ['gopi', 'hari'] });
    const plans = [];
    for (let i = 0; i < 28; i += 1) plans.push(await world.buy(inCommunity(communityId)));
    await expect(world.buy(inCommunity(communityId))).rejects.toThrow();
    world.at('2027-01-04T06:00:00.000Z');
    const cancelled = await world.lifecycle.cancel(await world.plan(plans[0].planId), { type: 'customer', id: 'c' });
    expect(cancelled.cancellation).toMatchObject({ completedAt: expect.any(String), unusedPaidVisits: 8 });
    const next = await world.buy(inCommunity(communityId));
    expect(dates(await world.visits(next.planId))[0]).toBe('2027-01-05');
    await expectAgreement(world, availability, [plans[0].planId, next.planId], [pool]);
  });

  it('SC-32 new weekdays are reserved before the old ones are given back', async () => {
    const { daysOfWeek: _fixed, ...flexible } = RULE;
    await start([{ ...EXTERIOR, recurrence: flexible }]);
    const communityId = `days-${Date.now()}`;
    const pool = await availability.commit({ communityId, crewId: 'crew-days', staffIds: ['indu', 'jose'] });
    const plan = await world.buy(inCommunity(communityId));
    world.at('2027-01-20T06:00:00.000Z');
    await world.workers();
    const changed = await world.lifecycle.changeServiceDays(await world.plan(plan.planId), ['WED', 'SAT']);
    expect(changed).toMatchObject({ preferredServiceDays: ['WED', 'SAT'], scheduleVersion: 2 });
    const visits = open(await world.visits(plan.planId));
    expect(dates(visits.filter((visit) => visit.billingCycle === 1))).toEqual(JANUARY);
    expect(dates(visits.filter((visit) => visit.billingCycle === 2))).toEqual(['2027-02-03', '2027-02-06', '2027-02-10', '2027-02-13', '2027-02-17']);
    await expectAgreement(world, availability, [plan.planId], [pool]);
  });

  it('SC-33 a fixed number of washes stays that number in a month with nine service days, beside a service with its own rule', async () => {
    await start([
      { serviceId: 'interior', name: 'Interior', categoryId: 'car-wash', visitsPerPeriod: 4, durationMinutes: 20, recurrence: { frequency: 'weekly', interval: 1, visitsPerWeek: 1, daysOfWeek: ['FRI'], entitlementPolicy: 'fixedPerBillingCycle' } },
      EXTERIOR,
    ]);
    const communityId = `fixed-${Date.now()}`;
    const pool = await availability.commit({ communityId, crewId: 'crew-fixed', staffIds: ['kavya', 'latha'] });
    const plan = await world.buy(inCommunity(communityId));
    const allocations = await world.capacity.listAllocations(plan.capacityReservationId!);
    const count = (serviceId: string, cycle: number) => allocations.filter((item) => item.serviceId === serviceId && item.billingCycle === cycle).length;
    // January and April 2027 have five Fridays, February has four.
    expect([1, 2, 3, 4, 5, 6].map((cycle) => count('interior', cycle))).toEqual([4, 4, 4, 4, 4, 4]);
    expect([1, 2, 3, 4, 5, 6].map((cycle) => count('exterior-wash', cycle))).toEqual([9, 8, 9, 9, 8, 9]);
    await expectAgreement(world, availability, [plan.planId], [pool]);
  });
});
