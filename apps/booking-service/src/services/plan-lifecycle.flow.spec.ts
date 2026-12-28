/**
 * Cancelling, changing days, and moving older plans to the rolling calendar, against DynamoDB Local.
 *
 *   BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest plan-lifecycle.flow
 */
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

import type { PackageVisitRecord } from '../types/package-visit.types';
import { createLocalTable, createWorld, useLocalTable, type World } from './rolling-plan.test-helper';

const { endpoint, table } = useLocalTable('booking-lifecycle');
const describeLocal = endpoint ? describe : describe.skip;
jest.setTimeout(60_000);

const BOUGHT = '2027-01-01T01:30:00.000Z';
/** 12 January, 08:00 in Kochi: a service day. */
const MID_JANUARY = '2027-01-12T02:30:00.000Z';
const CUSTOMER = { type: 'customer' as const, id: 'customer' };
const open = (visits: PackageVisitRecord[]) => visits.filter((visit) => visit.status === 'SCHEDULED');
const dates = (visits: PackageVisitRecord[]) => visits.map((visit) => visit.scheduleStartDate).sort();

describeLocal('Plan changes on the rolling calendar', () => {
  let world: World;
  beforeAll(() => createLocalTable(endpoint!, table));
  beforeEach(async () => { world = await createWorld({ now: BOUGHT }); });
  afterEach(() => {
    const balances = world.availability.balances();
    expect([balances.bucketSold, balances.bucketRenewal]).toEqual([balances.sold, balances.renewal]);
  });

  async function set(planId: string, date: string, patch: Partial<PackageVisitRecord>) {
    const visit = (await world.visits(planId)).find((item) => item.scheduleStartDate === date)!;
    await world.checkoutStore.saveVisitsWithPlan({ visits: [{ next: { ...visit, ...patch, version: visit.version + 1 }, expectedVersion: visit.version }] });
  }

  async function outbox(planId: string) {
    const client = DynamoDBDocumentClient.from(new DynamoDBClient({ endpoint, region: 'ap-south-1' }));
    const { Items } = await client.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `CUSTOMER_PLAN#${planId}`, ':sk': 'OUTBOX#' },
    }));
    return (Items ?? []).filter((item) => item.entityType === 'CustomerPlanChangeOutbox');
  }

  describe('cancel', () => {
    async function midway() {
      const plan = await world.buy();
      world.at(MID_JANUARY);
      await set(plan.planId, '2027-01-01', { status: 'COMPLETED' });
      await set(plan.planId, '2027-01-05', { status: 'COMPLETED' });
      await set(plan.planId, '2027-01-08', { status: 'MISSED' });
      await set(plan.planId, '2027-01-12', { status: 'IN_PROGRESS' });
      return world.plan(plan.planId);
    }

    it('PL-01 closes later visits, lets the one being washed finish, gives all other capacity back and records the event', async () => {
      const plan = await midway();
      const cancelled = await world.lifecycle.cancel(plan, CUSTOMER, 'Moving away');
      expect(cancelled).toMatchObject({
        status: 'CANCELLED', autoRenew: false,
        cancellation: { effectiveDate: '2027-01-12', reason: 'Moving away', completedAt: MID_JANUARY, unusedPaidVisits: 5 },
      });
      const visits = await world.visits(plan.planId);
      expect(visits.map((visit) => visit.status)).toEqual(['COMPLETED', 'COMPLETED', 'MISSED', 'IN_PROGRESS', ...Array(visits.length - 4).fill('CANCELLED')]);
      expect(visits.slice(4).every((visit) => visit.cancelReason === 'planCancelled' && !visit.crewAssignment)).toBe(true);
      // Three past visits and the running one keep their minutes.
      expect(world.availability.balances()).toMatchObject({ sold: 40, renewal: 0 });
      expect(await outbox(plan.planId)).toMatchObject([{ change: 'cancelled', idempotencyKey: `CustomerPlan.Cancelled:${plan.planId}`, payload: { effectiveDate: '2027-01-12', requestedBy: 'customer' } }]);
      expect((await world.schedules.getSchedule(plan.planId))!.nextGenerationAt).toBeUndefined();
    });

    it('PL-02 does not refund, but asks someone to look at the paid visits that were not delivered', async () => {
      const plan = await midway();
      await world.lifecycle.cancel(plan, CUSTOMER);
      expect(world.razorpay.refunds).toHaveLength(0);
      expect(await world.schedules.getException(plan.planId, 'cancellationReview')).toMatchObject({ status: 'open', code: 'PAID_VISITS_NOT_DELIVERED' });
    });

    it('PL-03 asking again changes nothing', async () => {
      const plan = await midway();
      const first = await world.lifecycle.cancel(plan, CUSTOMER);
      world.at('2027-01-15T02:30:00.000Z');
      expect(await world.lifecycle.cancel(first, { type: 'admin', id: 'admin-1' })).toEqual(first);
      // Also with a stale copy of the plan in hand.
      expect(await world.lifecycle.cancel(plan, CUSTOMER)).toMatchObject({ cancellation: first.cancellation });
      expect(await outbox(plan.planId)).toHaveLength(1);
      expect(world.availability.planReleases).toHaveLength(1);
    });

    it('PL-04 when Availability is unreachable the plan is still cancelled and the worker gives the capacity back later', async () => {
      const plan = await midway();
      world.availability.planReleaseFaults = 1;
      const cancelled = await world.lifecycle.cancel(plan, CUSTOMER);
      expect(cancelled.status).toBe('CANCELLED');
      expect(cancelled.cancellation!.completedAt).toBeUndefined();
      expect(open(await world.visits(plan.planId))).toHaveLength(0);
      world.at('2027-01-12T02:32:00.000Z');
      await world.workers();
      expect((await world.plan(plan.planId)).cancellation).toMatchObject({ completedAt: '2027-01-12T02:32:00.000Z', effectiveDate: '2027-01-12' });
      expect(world.availability.balances()).toMatchObject({ sold: 40, renewal: 0 });
    });

    it('PL-05 racing generators leave no open visit behind', async () => {
      const plan = await world.buy();
      world.at('2027-01-20T06:00:00.000Z');
      await Promise.all([
        ...Array.from({ length: 6 }, () => world.generation.runQuietly(plan.planId)),
        world.lifecycle.cancel(plan, CUSTOMER),
        ...Array.from({ length: 6 }, () => world.generation.runQuietly(plan.planId)),
      ]);
      world.at('2027-01-20T06:03:00.000Z');
      await world.workers();
      const visits = await world.visits(plan.planId);
      expect(open(visits).filter((visit) => visit.scheduleStartDate! >= '2027-01-20')).toHaveLength(0);
      expect(new Set(visits.map((visit) => visit.occurrenceId)).size).toBe(visits.length);
      expect((await world.plan(plan.planId)).cancellation!.completedAt).toBeDefined();
    });

    it('PL-06 waits for a visit that is being moved, then closes it too', async () => {
      const plan = await world.buy();
      world.at(MID_JANUARY);
      await set(plan.planId, '2027-01-19', { pendingTransfer: { operationId: 'op-1' } as PackageVisitRecord['pendingTransfer'] });
      expect((await world.lifecycle.cancel(await world.plan(plan.planId), CUSTOMER)).cancellation!.completedAt).toBeUndefined();
      expect(world.availability.planReleases).toHaveLength(0);
      await set(plan.planId, '2027-01-19', { pendingTransfer: undefined });
      world.at('2027-01-12T02:33:00.000Z');
      await world.workers();
      expect((await world.plan(plan.planId)).cancellation!.completedAt).toBeDefined();
      expect(open(await world.visits(plan.planId)).filter((visit) => visit.scheduleStartDate! >= '2027-01-12')).toHaveLength(0);
    });

    it('PL-07 waits until a captured renewal payment has become a paid cycle', async () => {
      const plan = await world.buy();
      world.at('2027-01-30T06:00:00.000Z');
      await world.workers();
      world.availability.renewalFault = 'unknownBefore';
      await world.renew(plan.planId).catch(() => undefined);
      await expect(world.lifecycle.cancel(await world.plan(plan.planId), CUSTOMER)).rejects.toMatchObject({ code: 'RENEWAL_PAYMENT_IN_PROGRESS', retryable: true });
      world.at('2027-01-30T06:05:00.000Z');
      await world.checkout.recoverDue();
      expect(await world.lifecycle.cancel(await world.plan(plan.planId), CUSTOMER)).toMatchObject({ status: 'CANCELLED', paidBillingCycles: [1, 2] });
    });

    it('PL-09 racing a renewal payment ends in one of two clean states', async () => {
      const plan = await world.buy();
      world.at('2027-01-30T06:00:00.000Z');
      await world.workers();
      const payment = await world.renewals.pay({ plan: await world.plan(plan.planId), idempotencyKey: 'race', provider: 'RAZORPAY' });
      const [captured, cancelled] = await Promise.allSettled([world.capture(payment), world.lifecycle.cancel(await world.plan(plan.planId), CUSTOMER)]);
      for (const at of ['2027-01-30T06:05:00.000Z', '2027-01-30T06:30:00.000Z']) {
        world.at(at);
        await world.checkout.recoverDue();
        await world.workers();
      }
      const after = await world.plan(plan.planId);
      if (cancelled.status === 'fulfilled') {
        expect(after.status).toBe('CANCELLED');
        expect(open(await world.visits(plan.planId)).filter((visit) => visit.scheduleStartDate! >= '2027-01-30')).toHaveLength(0);
        expect(world.availability.balances().renewal).toBe(0);
      } else {
        expect(captured.status).toBe('fulfilled');
        expect(after).toMatchObject({ paidBillingCycles: [1, 2] });
      }
    });

    it('PL-10 racing the extension of the reservation leaves nothing reserved', async () => {
      const plan = await world.buy();
      world.at('2027-02-01T06:00:00.000Z');
      await world.renew(plan.planId);
      world.availability.extendable = 1;
      await Promise.allSettled([world.renewals.runDue(), world.lifecycle.cancel(await world.plan(plan.planId), CUSTOMER), world.renewals.runDue()]);
      if ((await world.plan(plan.planId)).status !== 'CANCELLED') await world.lifecycle.cancel(await world.plan(plan.planId), CUSTOMER);
      world.at('2027-02-01T06:05:00.000Z');
      await world.workers();
      expect((await world.plan(plan.planId)).cancellation!.completedAt).toBeDefined();
      expect(world.availability.balances()).toMatchObject({ sold: 90, renewal: 0 });
      expect(open(await world.visits(plan.planId)).filter((visit) => visit.scheduleStartDate! >= '2027-02-01')).toHaveLength(0);
    });

    it('PL-08 an unpaid plan and a plan of the old engine are refused', async () => {
      const plan = await world.buy();
      await expect(world.lifecycle.cancel({ ...plan, paymentStatus: 'PENDING' }, CUSTOMER)).rejects.toMatchObject({ code: 'PLAN_NOT_PAID' });
      await expect(world.lifecycle.cancel({ ...plan, capacityEngine: undefined }, CUSTOMER)).rejects.toMatchObject({ code: 'PLAN_CHANGE_NOT_SUPPORTED' });
    });
  });

  describe('change of days', () => {
    it('PL-20 moves every cycle that has not started, keeps the running one, and records a new schedule version', async () => {
      const plan = await world.buy();
      world.at('2027-01-20T06:00:00.000Z');
      await world.generation.run(plan.planId);
      const changed = await world.lifecycle.changeServiceDays(await world.plan(plan.planId), ['SAT', 'WED']);
      expect(changed).toMatchObject({ preferredServiceDays: ['WED', 'SAT'], scheduleVersion: 2, visitWindow: { preferredDays: ['WED', 'SAT'] } });
      expect(changed.pendingScheduleChange).toBeUndefined();
      const visits = await world.visits(plan.planId);
      expect(dates(open(visits).filter((visit) => visit.billingCycle === 1))).toHaveLength(9);
      expect(dates(open(visits).filter((visit) => visit.billingCycle === 2))).toEqual(['2027-02-03', '2027-02-06', '2027-02-10', '2027-02-13', '2027-02-17']);
      expect(visits.filter((visit) => visit.status === 'CANCELLED').every((visit) => visit.cancelReason === 'scheduleReleased')).toBe(true);
      expect(await world.schedules.listRevisions(plan.planId)).toMatchObject([
        { version: 1, preferredDays: ['TUE', 'FRI'] }, { version: 2, preferredDays: ['WED', 'SAT'], effectiveFromDate: '2027-02-01', reason: 'daysChanged' },
      ]);
      expect(await outbox(plan.planId)).toMatchObject([{ change: 'scheduleChanged', payload: { scheduleVersion: 2, effectiveFromDate: '2027-02-01' } }]);
    });

    it('PL-21 no capacity on the new days: refused, and the customer keeps everything as it was', async () => {
      const plan = await world.buy();
      const before = await world.visits(plan.planId);
      world.availability.fullDays.add('SAT');
      await expect(world.lifecycle.changeServiceDays(plan, ['WED', 'SAT'])).rejects.toMatchObject({ code: 'CAPACITY_UNAVAILABLE' });
      const after = await world.plan(plan.planId);
      expect(after).toMatchObject({ preferredServiceDays: ['TUE', 'FRI'], scheduleVersion: 1 });
      expect(after.pendingScheduleChange).toBeUndefined();
      expect(await world.visits(plan.planId)).toEqual(before);
    });

    it('PL-22 refuses days the package does not offer, days it fixes, and a plan with no later cycle', async () => {
      const plan = await world.buy();
      await expect(world.lifecycle.changeServiceDays(plan, ['SUN', 'WED'])).rejects.toMatchObject({ code: 'SERVICE_DAY_NOT_OFFERED' });
      const fixed = { ...plan, includedServices: [{ ...plan.includedServices[0], recurrence: { ...plan.includedServices[0].recurrence!, daysOfWeek: ['TUE' as const, 'FRI' as const] } }] };
      await expect(world.lifecycle.changeServiceDays(fixed, ['WED', 'SAT'])).rejects.toMatchObject({ code: 'SERVICE_DAYS_FIXED' });
      const ending = await world.checkout.disableAutoRenew(plan);
      await expect(world.lifecycle.changeServiceDays(ending, ['WED', 'SAT'])).rejects.toMatchObject({ code: 'SCHEDULE_CHANGE_NOT_AVAILABLE' });
    });
  });

  describe('moving older plans over', () => {
    async function older() {
      world.configure({ VISIT_GENERATION_STRATEGY: 'legacyPregenerated' });
      const plan = await world.buy();
      world.configure();
      world.at(MID_JANUARY);
      return plan;
    }

    it('MG-01 a dry run writes nothing and says what would happen', async () => {
      const plan = await older();
      expect(await world.adoption.adopt(plan.planId, { apply: false })).toMatchObject({ outcome: 'wouldAdopt', matchedVisits: 52, missingVisits: 0, repairs: 0, mismatchedVisitIds: [] });
      expect(await world.plan(plan.planId)).toEqual(plan);
      expect(await world.schedules.getSchedule(plan.planId)).toBeNull();
    });

    it('MG-02 keeps every stored visit and only adds what comes later', async () => {
      const plan = await older();
      const before = await world.visits(plan.planId);
      expect(await world.adoption.adopt(plan.planId, { apply: true })).toMatchObject({ outcome: 'adopted' });
      expect(await world.adoption.adopt(plan.planId, { apply: true })).toMatchObject({ outcome: 'alreadyRolling' });
      await world.workers();
      expect(await world.visits(plan.planId)).toEqual(before);
      expect(await world.plan(plan.planId)).toMatchObject({ generationStrategy: 'rollingGenerationV2', visitProgress: { totalVisits: 9 } });
      world.at('2027-02-01T06:00:00.000Z');
      await world.renew(plan.planId);
      world.availability.extendable = 1;
      await world.workers();
      expect(await world.visits(plan.planId)).toHaveLength(52);
      expect(await world.plan(plan.planId)).toMatchObject({ billingCycleCount: 7 });
    });

    it('MG-03 leaves a plan that contradicts its reservation for a person', async () => {
      const plan = await older();
      await set(plan.planId, '2027-01-19', { scheduleStartDate: '2027-01-20', scheduleEndDate: '2027-01-20', serviceDate: '2027-01-20' });
      const [wrong] = (await world.visits(plan.planId)).filter((visit) => visit.scheduleStartDate === '2027-01-20');
      expect(await world.adoption.adopt(plan.planId, { apply: true })).toMatchObject({ outcome: 'needsReview', reason: 'VISITS_NOT_IN_RESERVATION', mismatchedVisitIds: [wrong.visitId] });
      expect((await world.plan(plan.planId)).generationStrategy).toBeUndefined();
      await expect(world.lifecycle.cancel(plan, CUSTOMER)).rejects.toMatchObject({ code: 'PLAN_NEEDS_REVIEW' });
    });

    it('MG-04 can be undone: every reserved visit is written again and the marker goes', async () => {
      const plan = await world.buy();
      expect(await world.visits(plan.planId)).toHaveLength(9);
      expect(await world.adoption.revert(plan.planId)).toEqual({ planId: plan.planId, created: 43 });
      const reverted = await world.plan(plan.planId);
      expect(reverted).toMatchObject({ generationStrategy: 'legacyPregenerated', visitProgress: { totalVisits: 9 } });
      expect(await world.visits(plan.planId)).toHaveLength(52);
      expect((await world.schedules.getSchedule(plan.planId))!.nextGenerationAt).toBeUndefined();
      // And taken over once more.
      expect(await world.adoption.adopt(plan.planId, { apply: true })).toMatchObject({ outcome: 'adopted' });
      expect((await world.schedules.listRevisions(plan.planId)).map((item) => item.reason)).toEqual(['purchase', 'migration']);
    });

    it('MG-05 cancelling an older plan takes it over first', async () => {
      const plan = await older();
      const cancelled = await world.lifecycle.cancel(plan, CUSTOMER);
      expect(cancelled).toMatchObject({ status: 'CANCELLED', cancellation: { completedAt: expect.any(String) } });
      expect(open(await world.visits(plan.planId)).filter((visit) => visit.scheduleStartDate! >= '2027-01-12')).toHaveLength(0);
    });

    it('MG-06 the operator script: dry run by community in pages, apply, and undo', async () => {
      const { migrateRollingGeneration } = await import('../scripts/migrate-rolling-generation');
      const communityId = `community-${Date.now()}`;
      world.configure({ VISIT_GENERATION_STRATEGY: 'legacyPregenerated' });
      const location = { fulfilmentType: 'community' as const, communityId };
      const bought = [await world.buy({ location }), await world.buy({ location }), await world.buy({ location })];
      await world.buy();
      world.configure();
      const deps = { plans: world.plans, adoption: world.adoption };
      const options = { communityId, limit: 2, revert: false, apply: false };
      const first = await migrateRollingGeneration(deps, options);
      expect(first).toMatchObject({ dryRun: true, examined: 2, counts: { wouldAdopt: 2 }, failed: [] });
      const second = await migrateRollingGeneration(deps, { ...options, cursor: first.nextCursor });
      expect(second).toMatchObject({ examined: 1, counts: { wouldAdopt: 1 } });
      expect([...first.plans, ...second.plans].map((item) => item.planId).sort()).toEqual(bought.map((item) => item.planId).sort());
      expect((await world.plan(bought[0].planId)).generationStrategy).toBeUndefined();
      expect(await migrateRollingGeneration(deps, { ...options, limit: 10, apply: true })).toMatchObject({ counts: { adopted: 3 } });
      expect(await migrateRollingGeneration(deps, { ...options, limit: 10, apply: true })).toMatchObject({ counts: { alreadyRolling: 3 }, plans: [] });
      expect(await migrateRollingGeneration(deps, { ...options, limit: 10, revert: true, apply: true })).toMatchObject({ action: 'revert', counts: { reverted: 3 } });
      expect((await world.plan(bought[0].planId)).generationStrategy).toBe('legacyPregenerated');
    });

    it('MG-07 the operator script refuses unclear or unconfirmed calls', async () => {
      const { parseArguments } = await import('../scripts/migrate-rolling-generation');
      const env = { DYNAMODB_TABLE_NAME: 't' };
      expect(parseArguments(['--table', 't', '--all'], env)).toMatchObject({ apply: false, limit: 100 });
      for (const argv of [['--all'], ['--table', 'x', '--all'], ['--table', 't'], ['--table', 't', '--all', '--plan', 'p'], ['--table', 't', '--all', '--apply'], ['--table', 't', '--all', '--apply', '--confirm-table', 'x']]) {
        expect(() => parseArguments(argv, env)).toThrow();
      }
    });
  });
});
