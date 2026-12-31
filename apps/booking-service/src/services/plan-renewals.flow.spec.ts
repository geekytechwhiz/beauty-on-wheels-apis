/**
 * V2 plan renewals against DynamoDB Local: real repositories, conditional writes
 * and transactions; Availability and Razorpay are in-memory fakes.
 *
 *   BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest plan-renewals.flow
 */
import type { CustomerPlanRecord, PlanPaymentRecord } from '../types/customer-plan.types';
import type * as ConfigModule from '../configs/capacity-v2.config';
import type * as CheckoutModule from './plan-checkout-v2.service';
import type * as RenewalsModule from './plan-renewals.service';
import type * as CheckoutRepoModule from '../repositories/plan-checkout.repository';
import type * as PlansRepoModule from '../repositories/customer-plans.repository';
import type * as BookingsRepoModule from '../repositories/bookings.repository';
import type * as RulesModule from '../domain/v2-visit-rules';
import type * as GenerationModule from './visit-generation.service';
import type * as ScheduleRepoModule from '../repositories/plan-schedule.repository';
import type * as HelperModule from './plan-checkout-v2.test-helper';

const endpoint = process.env.BOOKING_DYNAMODB_LOCAL_ENDPOINT;
const describeLocal = endpoint ? describe : describe.skip;
const TABLE = `booking-renew-${process.pid}-${Date.now()}`;

if (endpoint) {
  process.env.AWS_ENDPOINT_URL_DYNAMODB = endpoint;
  process.env.AWS_REGION = 'ap-south-1';
  process.env.AWS_ACCESS_KEY_ID = 'local';
  process.env.AWS_SECRET_ACCESS_KEY = 'local';
  process.env.DYNAMODB_TABLE_NAME = TABLE;
  process.env.STAGE = 'dev';
}

// Bought on 2 Jan 2027 (IST). Cycle 2 starts 2 Feb: payable from 30 Jan, until the start of 5 Feb.
const BOUGHT = '2027-01-02T04:30:00.000Z';
const OPENS = '2027-01-29T18:30:00.000Z';
const CYCLE_STARTS = '2027-02-01T18:30:00.000Z';
const PAY_BY = '2027-02-04T18:30:00.000Z';

describeLocal('V2 plan renewals on DynamoDB Local', () => {
  let modules: {
    config: typeof ConfigModule; checkout: typeof CheckoutModule; renewals: typeof RenewalsModule;
    checkoutRepo: typeof CheckoutRepoModule; plansRepo: typeof PlansRepoModule; bookingsRepo: typeof BookingsRepoModule;
    generation: typeof GenerationModule; scheduleRepo: typeof ScheduleRepoModule; rules: typeof RulesModule; helper: typeof HelperModule;
  };
  let plans: PlansRepoModule.CustomerPlansRepository;
  let repo: CheckoutRepoModule.PlanCheckoutRepository;
  let availability: HelperModule.FakeAvailability;
  let razorpay: HelperModule.FakeRazorpay;
  let checkout: CheckoutModule.PlanCheckoutV2Service;
  let renewals: RenewalsModule.PlanRenewalsService;
  let settings: ConfigModule.CapacityV2Config;
  const clock = { now: new Date(BOUGHT) };
  let planSeq = 0;

  beforeAll(async () => {
    const { DynamoDBClient, CreateTableCommand, waitUntilTableExists } = await import('@aws-sdk/client-dynamodb');
    const client = new DynamoDBClient({ endpoint, region: 'ap-south-1', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } });
    const gsi = (n: number) => ({
      IndexName: `GSI${n}`,
      KeySchema: [{ AttributeName: `GSI${n}PK`, KeyType: 'HASH' as const }, { AttributeName: `GSI${n}SK`, KeyType: 'RANGE' as const }],
      Projection: { ProjectionType: 'ALL' as const },
    });
    await client.send(new CreateTableCommand({
      TableName: TABLE,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK', 'GSI3PK', 'GSI3SK', 'GSI4PK', 'GSI4SK']
        .map((name) => ({ AttributeName: name, AttributeType: 'S' as const })),
      KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
      GlobalSecondaryIndexes: [gsi(1), gsi(2), gsi(3), gsi(4)],
    }));
    await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: TABLE });

    modules = {
      config: await import('../configs/capacity-v2.config'),
      checkout: await import('./plan-checkout-v2.service'),
      renewals: await import('./plan-renewals.service'),
      checkoutRepo: await import('../repositories/plan-checkout.repository'),
      plansRepo: await import('../repositories/customer-plans.repository'),
      bookingsRepo: await import('../repositories/bookings.repository'),
      generation: await import('./visit-generation.service'),
      scheduleRepo: await import('../repositories/plan-schedule.repository'),
      rules: await import('../domain/v2-visit-rules'),
      helper: await import('./plan-checkout-v2.test-helper'),
    };
  });

  beforeEach(() => {
    clock.now = new Date(BOUGHT);
    configure({});
    plans = new modules.plansRepo.CustomerPlansRepository();
    repo = new modules.checkoutRepo.PlanCheckoutRepository();
    availability = new modules.helper.FakeAvailability(() => clock.now, 2_000, { cycles: 3, perCycle: 4, minutesPerVisit: 30 });
    razorpay = new modules.helper.FakeRazorpay();
    const generation = new modules.generation.VisitGenerationService({
      plans, schedules: new modules.scheduleRepo.PlanScheduleRepository(() => 2), checkout: repo, capacity: availability,
      config: () => settings, clock: () => clock.now,
    });
    checkout = new modules.checkout.PlanCheckoutV2Service({
      generation,
      plans, checkout: repo, capacity: availability, razorpay: () => razorpay,
      bookings: new modules.bookingsRepo.BookingsRepository(), config: () => settings, clock: () => clock.now,
    });
    renewals = new modules.renewals.PlanRenewalsService({
      plans, checkout: repo, capacity: availability, payments: checkout, exceptions: generation.exceptions, config: () => settings, clock: () => clock.now,
    });
  });

  afterEach(async () => {
    const balances = availability.balances();
    expect([balances.bucketSold, balances.bucketRenewal]).toEqual([balances.sold, balances.renewal]);
    // Tests share one table: leave no due work for the next one.
    settings = { ...settings, renewalsEnabled: true };
    for (const { planId, billingCycle } of await repo.listDueRenewals('2199-01-01T00:00:00.000Z', 100)) {
      if (billingCycle) {
        const row = (await repo.getRenewal(planId, billingCycle))!;
        await repo.saveRenewal({ ...row, nextActionAt: undefined, version: row.version + 1 }, row.version);
      } else await repo.finishHorizon((await repo.getHorizon(planId))!, null);
    }
  });

  function configure(env: NodeJS.ProcessEnv): void {
    settings = modules.config.loadCapacityV2Config({ CAPACITY_ENGINE: 'v2', STAGE: 'dev', ...env });
  }

  async function newPlan(overrides: Partial<CustomerPlanRecord> = {}): Promise<CustomerPlanRecord> {
    planSeq += 1;
    const planId = `PL-renew-${process.pid}-${planSeq}`;
    const record: CustomerPlanRecord = {
      planId,
      customerId: `customer-${planSeq}`,
      vendorId: 'vendor-1',
      packageId: 'pkg-monthly',
      offeringId: 'pkg-monthly',
      vehicleId: 'veh-1',
      vehicleType: 'SEDAN',
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      billingPeriod: 'monthly',
      cadence: 'MONTHLY',
      remainingVisits: 4,
      entitlements: [{ serviceId: 'exterior-wash', quantity: 4 }],
      includedServices: [{ name: 'Exterior wash', serviceKey: 'exterior-wash', categoryId: 'wash', visitsPerPeriod: 4, durationMinutes: 30 }],
      visitWindowId: 'morning',
      visitWindow: { visitWindowId: 'morning', label: 'Morning', startTime: '06:00', endTime: '10:00', preferredDays: ['MON', 'WED', 'FRI'], timezone: 'Asia/Kolkata' },
      location: { fulfilmentType: 'community', communityId: 'community-1', parkingBay: 'B-12' },
      pricingSnapshot: { totalAmount: 649, totalMinor: 649, currency: 'INR', packageId: 'pkg-monthly', offeringId: 'pkg-monthly', vehicleType: 'SEDAN', packageVersion: 3 },
      autoRenew: true,
      version: 1,
      createdAt: clock.now.toISOString(),
      updatedAt: clock.now.toISOString(),
      capacityEngine: 'v2',
      ...overrides,
    };
    await plans.createPlan(record, `hash-${planId}`, `key-${planId}`);
    return record;
  }

  /** A paid plan, bought through the real checkout. */
  async function boughtPlan(overrides: Partial<CustomerPlanRecord> = {}): Promise<CustomerPlanRecord> {
    const plan = await newPlan(overrides);
    const pending = await checkout.initiate({ plan, customerId: plan.customerId, idempotencyKey: `buy-${plan.planId}`, provider: 'RAZORPAY' });
    await capture(pending);
    return reload(plan.planId);
  }

  async function reload(planId: string): Promise<CustomerPlanRecord> {
    return (await plans.getPlan(planId))!;
  }

  async function capture(payment: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    return checkout.recordCapture({
      planId: payment.planId, paymentId: payment.paymentId, providerPaymentId: razorpay.pay(payment.providerOrderId!), source: 'webhook',
    });
  }

  const pay = async (planId: string, key: string) => renewals.pay({ plan: await reload(planId), idempotencyKey: key, provider: 'RAZORPAY' });
  const at = (iso: string) => { clock.now = new Date(iso); };
  const visitsOf = async (planId: string, cycle: number) => (await plans.listVisits(planId)).filter((visit) => visit.billingCycle === cycle);

  it('schedules the first renewal with the plan: 3 days before, 3 days after, at the purchased price', async () => {
    const plan = await boughtPlan();
    expect(await renewals.view(plan)).toEqual({
      billingCycle: 2, cycleStartDate: '2027-02-02', cycleEndDateExclusive: '2027-03-02', status: 'scheduled',
      opensAt: OPENS, payBy: PAY_BY, amountMinor: 649, currency: 'INR', payable: false,
    });
    await expect(pay(plan.planId, 'early')).rejects.toMatchObject({ code: 'RENEWAL_NOT_DUE' });

    at(OPENS);
    await renewals.runDue();
    expect(await repo.getRenewal(plan.planId, 2)).toMatchObject({ status: 'due', nextActionAt: PAY_BY });
    expect(await renewals.view(plan)).toMatchObject({ status: 'due', payable: true });
  });

  describe('billing events', () => {
    const outbox = async (planId: string) => {
      const { ddbDocClient } = await import('@api-hub/utils');
      const { QueryCommand } = await import('@aws-sdk/lib-dynamodb');
      const { Items } = await ddbDocClient.send(new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        ExpressionAttributeValues: { ':pk': `CUSTOMER_PLAN#${planId}`, ':sk': 'OUTBOX#CustomerPlan.' },
      }));
      return (Items ?? []).map((item) => [item.change, item.payload.billingCycle]);
    };
    beforeEach(() => { process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED = 'true'; });
    afterEach(() => { delete process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED; });

    it('reports a renewal once when it opens and once when it is paid', async () => {
      const plan = await boughtPlan();
      expect(await outbox(plan.planId)).toEqual([]);
      at(OPENS);
      await renewals.runDue();
      await renewals.runDue();
      expect(await outbox(plan.planId)).toEqual([['renewalDue', 2]]);
      const paid = await capture(await pay(plan.planId, 'renew-events'));
      await checkout.recordCapture({ planId: plan.planId, paymentId: paid.paymentId, providerPaymentId: paid.providerPaymentId!, source: 'clientConfirm' });
      expect((await outbox(plan.planId)).sort()).toEqual([['renewalDue', 2], ['renewed', 2]]);
    });

    it('reports a failed payment only when the provider refused one and the attempt has ended', async () => {
      const refused = await boughtPlan();
      const left = await boughtPlan();
      at(OPENS);
      const payment = await pay(refused.planId, 'refused');
      await pay(left.planId, 'left');
      razorpay.pay(payment.providerOrderId!, { status: 'failed' });
      await checkout.recoverDue();
      expect(await outbox(refused.planId)).toEqual([]);
      at('2027-01-30T04:30:00.000Z');
      await checkout.recoverDue();
      await checkout.recoverDue();
      expect(await outbox(refused.planId)).toEqual([['paymentFailed', 2]]);
      expect(await outbox(left.planId)).toEqual([]);
    });
  });

  it('lead and grace days are settings', async () => {
    configure({ RENEWAL_LEAD_DAYS: '5', RENEWAL_GRACE_DAYS: '1' });
    expect(await renewals.view(await boughtPlan())).toMatchObject({ opensAt: '2027-01-27T18:30:00.000Z', payBy: '2027-02-02T18:30:00.000Z' });
    expect(() => modules.config.loadCapacityV2Config({ RENEWAL_PRICE_POLICY: 'currentPrice' })).toThrow('purchasedPrice');
  });

  it('EG-N03 EG-N04 a paid renewal makes exactly the reserved visits deliverable, once, and schedules the next one', async () => {
    const plan = await boughtPlan();
    const before = (await plans.listVisits(plan.planId)).map((visit) => visit.visitId).sort();
    at(OPENS);
    const reserved = (await visitsOf(plan.planId, 2))[0];
    expect(() => modules.rules.assertVisitDeliverable(reserved)).toThrow('has not been paid');

    const payment = await pay(plan.planId, 'renew-2');
    expect(payment).toMatchObject({ checkoutState: 'paymentPending', billingCycle: 2, amountMinor: 649, providerAmountMinor: 64_900 });
    const paid = await capture(payment);
    expect(paid.checkoutState).toBe('completed');
    // The same capture reported again, and the same request replayed, change nothing.
    await checkout.recordCapture({ planId: plan.planId, paymentId: paid.paymentId, providerPaymentId: paid.providerPaymentId!, source: 'clientConfirm' });

    const renewed = await reload(plan.planId);
    expect(renewed).toMatchObject({ paidBillingCycles: [1, 2], remainingVisits: 8, autoRenew: true });
    const cycleTwo = await visitsOf(plan.planId, 2);
    expect(cycleTwo.map((visit) => visit.entitlementStatus)).toEqual(['paid', 'paid', 'paid', 'paid']);
    expect((await plans.listVisits(plan.planId)).map((visit) => visit.visitId).sort()).toEqual(before);
    expect(availability.renewal).toBe(120);
    expect(await repo.getRenewal(plan.planId, 2)).toMatchObject({ status: 'paid', paidAttemptId: paid.paymentId });
    expect(await repo.getRenewal(plan.planId, 3)).toMatchObject({ status: 'scheduled', cycleStartDate: '2027-03-02' });
    await expect(pay(plan.planId, 'again')).rejects.toMatchObject({ code: 'RENEWAL_NOT_DUE' });
  });

  it('two devices paying at once share one live payment', async () => {
    const plan = await boughtPlan();
    at(OPENS);
    const orders = razorpay.createOrderCalls;
    const results = await Promise.allSettled(['a', 'b', 'c'].map((key) => pay(plan.planId, key)));
    const ids = new Set(results.flatMap((result) => (result.status === 'fulfilled' ? [result.value.paymentId] : [])));
    expect(ids.size).toBe(1);
    expect((await plans.listPayments(plan.planId)).filter((payment) => payment.billingCycle === 2)).toHaveLength(1);
    expect(razorpay.createOrderCalls - orders).toBeLessThanOrEqual(1);
  });

  it('a second capture for a renewed cycle is set aside for review, never applied twice', async () => {
    const plan = await boughtPlan();
    at(OPENS);
    const first = await pay(plan.planId, 'first');
    at('2027-01-29T19:30:00.000Z');
    await checkout.recoverDue();
    const second = await pay(plan.planId, 'second');
    expect(second.paymentId).not.toBe(first.paymentId);
    // The customer completes both checkout pages.
    expect((await capture(second)).checkoutState).toBe('completed');
    expect((await capture(first)).checkoutState).toBe('latePaymentRecovery');
    expect((await repo.listExceptions('open', 100)).filter((item) => item.planId === plan.planId)).toMatchObject([{ kind: 'duplicateCapture', paymentId: first.paymentId }]);
    expect(await reload(plan.planId)).toMatchObject({ paidBillingCycles: [1, 2] });
  });

  it('paying an expired checkout page still renews while the cycle is reserved', async () => {
    const plan = await boughtPlan();
    at(OPENS);
    const payment = await pay(plan.planId, 'slow');
    at('2027-01-30T04:30:00.000Z');
    await checkout.recoverDue();
    expect((await repo.getAttempt(plan.planId, payment.paymentId))!.checkoutState).toBe('expired');
    expect((await capture(payment)).checkoutState).toBe('completed');
    expect(await reload(plan.planId)).toMatchObject({ paidBillingCycles: [1, 2] });
  });

  it('EG-N05 an unpaid renewal keeps its capacity through the grace period, then gives it back', async () => {
    const plan = await boughtPlan();
    at(CYCLE_STARTS);
    await renewals.runDue();
    at('2027-02-04T18:29:00.000Z');
    await renewals.runDue();
    expect(availability.renewal).toBe(240);
    expect(await renewals.view(plan)).toMatchObject({ payable: true });

    at(PAY_BY);
    await renewals.runDue();
    expect(availability).toMatchObject({ sold: 120, renewal: 0 });
    const lapsed = await reload(plan.planId);
    expect(lapsed).toMatchObject({ paidBillingCycles: [1], autoRenew: false });
    expect(await repo.getRenewal(plan.planId, 2)).toMatchObject({ status: 'released' });
    // EG-N07: visits already paid for are untouched.
    expect((await visitsOf(plan.planId, 1)).every((visit) => visit.status === 'SCHEDULED' && visit.entitlementStatus === 'paid')).toBe(true);
    for (const cycle of [2, 3]) {
      expect((await visitsOf(plan.planId, cycle)).every((visit) => visit.status === 'CANCELLED' && visit.entitlementStatus === 'released')).toBe(true);
    }
    expect(await renewals.view(lapsed)).toBeUndefined();
    expect(await renewals.runDue()).toEqual({ processed: 0, failed: 0 });
  });

  it('never gives capacity back over a payment whose notification was lost', async () => {
    const plan = await boughtPlan();
    at(OPENS);
    const payment = await pay(plan.planId, 'lost');
    razorpay.pay(payment.providerOrderId!);
    at(PAY_BY);
    await renewals.runDue();
    expect(await reload(plan.planId)).toMatchObject({ paidBillingCycles: [1, 2], autoRenew: true });
    expect(await repo.getRenewal(plan.planId, 2)).toMatchObject({ status: 'paid' });
  });

  it('waits when the payment provider cannot be reached', async () => {
    const plan = await boughtPlan();
    at(OPENS);
    await pay(plan.planId, 'outage');
    at('2027-01-30T04:30:00.000Z');
    await checkout.recoverDue();
    at(PAY_BY);
    const outage = jest.spyOn(razorpay, 'fetchOrderPayments').mockRejectedValue(new Error('timeout'));
    expect(await renewals.runDue()).toEqual({ processed: 1, failed: 1 });
    expect(availability.renewal).toBe(240);
    outage.mockRestore();
    at('2027-02-04T19:00:00.000Z');
    await renewals.runDue();
    expect(availability.renewal).toBe(0);
  });

  it('money that arrives after the capacity was given back is kept for review', async () => {
    const plan = await boughtPlan();
    at(OPENS);
    const payment = await pay(plan.planId, 'late');
    at(PAY_BY);
    await renewals.runDue();
    await expect(pay(plan.planId, 'too-late')).rejects.toThrow('already paid');
    expect((await capture(payment)).checkoutState).toBe('latePaymentRecovery');
    expect((await repo.listExceptions('open', 100)).filter((item) => item.planId === plan.planId)).toMatchObject([{ kind: 'latePayment' }]);
    expect(await reload(plan.planId)).toMatchObject({ paidBillingCycles: [1] });
  });

  it('finishes a captured renewal after Availability was unreachable, and auto-renewal cannot be turned off meanwhile', async () => {
    const plan = await boughtPlan();
    at(OPENS);
    const payment = await pay(plan.planId, 'interrupted');
    availability.renewalFault = 'unknownBefore';
    expect((await capture(payment)).checkoutState).toBe('capacityConfirming');
    await expect(checkout.disableAutoRenew(await reload(plan.planId))).rejects.toMatchObject({ code: 'RENEWAL_PAYMENT_IN_PROGRESS' });
    at('2027-01-29T18:40:00.000Z');
    await checkout.recoverDue();
    expect(await reload(plan.planId)).toMatchObject({ paidBillingCycles: [1, 2] });
  });

  it('EG-N06 turning auto-renewal off closes the renewal', async () => {
    const plan = await boughtPlan();
    const off = await checkout.disableAutoRenew(plan);
    expect(off.autoRenew).toBe(false);
    expect(await renewals.view(off)).toBeUndefined();
    at(OPENS);
    await renewals.runDue();
    expect(await repo.getRenewal(plan.planId, 2)).toMatchObject({ status: 'released' });
    await expect(pay(plan.planId, 'off')).rejects.toThrow('already paid');
  });

  it('EG-N10 a plan bought without auto-renewal has nothing to renew', async () => {
    const plan = await boughtPlan({ autoRenew: false });
    expect(await repo.getRenewal(plan.planId, 2)).toBeNull();
    expect(availability.renewal).toBe(0);
  });

  it('EG-N08 EG-S08 closing sales refuses new purchases, lets a held checkout finish and lets customers renew', async () => {
    const existing = await boughtPlan();
    const heldPlan = await newPlan();
    const held = await checkout.initiate({ plan: heldPlan, customerId: heldPlan.customerId, idempotencyKey: 'held', provider: 'RAZORPAY' });
    availability.salesClosed = true;

    const refused = await newPlan();
    await expect(checkout.initiate({ plan: refused, customerId: refused.customerId, idempotencyKey: 'new', provider: 'RAZORPAY' }))
      .rejects.toMatchObject({ code: 'CAPACITY_SALES_CLOSED' });
    expect((await capture(held)).checkoutState).toBe('completed');
    at(OPENS);
    expect((await capture(await pay(existing.planId, 'renew-closed'))).checkoutState).toBe('completed');
    expect(await reload(existing.planId)).toMatchObject({ paidBillingCycles: [1, 2] });
  });

  it('EG-N09 each renewal tops the reserved cycles up again without duplicate visits', async () => {
    const plan = await boughtPlan();
    at(OPENS);
    await capture(await pay(plan.planId, 'renew'));
    await renewals.runDue();
    expect(await reload(plan.planId)).toMatchObject({ billingCycleCount: 3 });

    at(CYCLE_STARTS);
    availability.extendable = 1;
    await renewals.runDue();
    const extended = await reload(plan.planId);
    expect(extended).toMatchObject({ billingCycleCount: 4, paidBillingCycles: [1, 2], remainingVisits: 8 });
    expect(extended.billingCycles!.map((cycle) => cycle.startDate)).toEqual(['2027-01-02', '2027-02-02', '2027-03-02', '2027-04-02']);
    const visits = await plans.listVisits(plan.planId);
    expect(visits.map((visit) => visit.ordinal)).toEqual(Array.from({ length: 16 }, (_, index) => index + 1));
    expect(visits.map((visit) => visit.sequence)).toEqual(visits.map((visit) => visit.ordinal));
    expect((await visitsOf(plan.planId, 4)).every((visit) => visit.entitlementStatus === 'renewalReserved')).toBe(true);
    expect(await repo.getHorizon(plan.planId)).toBeNull();

    // Lost answer: Availability already added the cycle, Booking applies it once.
    await checkout.applyExtensions(extended, (await availability.extendRenewalCycles({ reservationId: extended.capacityReservationId! })).extensions);
    expect(await plans.listVisits(plan.planId)).toHaveLength(16);
  });

  it('keeps asking daily while the next cycle cannot be reserved, then schedules the renewal that was waiting for it', async () => {
    availability = Object.assign(availability, { shape: { cycles: 2, perCycle: 4, minutesPerVisit: 30 } });
    const plan = await boughtPlan();
    at(OPENS);
    await capture(await pay(plan.planId, 'renew'));
    expect(await repo.getRenewal(plan.planId, 3)).toBeNull();
    availability.extendBlocked = { code: 'CAPACITY_UNAVAILABLE', message: 'full', billingCycle: 4, startDate: '2027-04-02', endDateExclusive: '2027-05-02' };
    at(CYCLE_STARTS);
    await renewals.runDue();
    expect(await repo.getHorizon(plan.planId)).toMatchObject({ nextActionAt: '2027-02-02T18:30:00.000Z' });

    availability.extendBlocked = undefined;
    availability.extendable = 1;
    at('2027-02-02T18:30:00.000Z');
    await renewals.runDue();
    expect(await repo.getRenewal(plan.planId, 3)).toMatchObject({ status: 'scheduled', cycleStartDate: '2027-03-02' });
  });

  it('switched off, nothing is payable and nothing lapses', async () => {
    const plan = await boughtPlan();
    configure({ PLAN_RENEWALS_ENABLED: 'false' });
    at(PAY_BY);
    expect(await renewals.runDue()).toEqual({ processed: 0, failed: 0 });
    await expect(pay(plan.planId, 'off')).rejects.toThrow('already paid');
    expect(availability.renewal).toBe(240);
  });
});
