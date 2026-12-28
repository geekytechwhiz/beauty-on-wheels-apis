/**
 * V2 plan checkout against DynamoDB Local (real Booking repositories, real
 * conditional writes and transactions). Availability and Razorpay are
 * contract-faithful in-memory fakes; nothing leaves the machine.
 *
 *   BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest plan-checkout-v2.flow
 */
import type { CustomerPlanRecord, PlanPaymentRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import type * as ConfigModule from '../configs/capacity-v2.config';
import type * as ServiceModule from './plan-checkout-v2.service';
import type * as CheckoutRepoModule from '../repositories/plan-checkout.repository';
import type * as PlansRepoModule from '../repositories/customer-plans.repository';
import type * as BookingsRepoModule from '../repositories/bookings.repository';
import type * as WebhookModule from './razorpay-webhook.service';
import type * as RulesModule from '../domain/v2-visit-rules';
import type * as UtilsModule from '@api-hub/utils';
import type * as GenerationModule from './visit-generation.service';
import type * as ScheduleRepoModule from '../repositories/plan-schedule.repository';
import type * as HelperModule from './plan-checkout-v2.test-helper';
type FakeAvailability = HelperModule.FakeAvailability;
type FakeRazorpay = HelperModule.FakeRazorpay;

const endpoint = process.env.BOOKING_DYNAMODB_LOCAL_ENDPOINT;
const describeLocal = endpoint ? describe : describe.skip;
const TABLE = `booking-p4-${process.pid}-${Date.now()}`;

if (endpoint) {
  process.env.AWS_ENDPOINT_URL_DYNAMODB = endpoint;
  process.env.AWS_REGION = 'ap-south-1';
  process.env.AWS_ACCESS_KEY_ID = 'local';
  process.env.AWS_SECRET_ACCESS_KEY = 'local';
  process.env.DYNAMODB_TABLE_NAME = TABLE;
  process.env.STAGE = 'dev';
}

describeLocal('V2 plan checkout on DynamoDB Local', () => {
  let config: typeof ConfigModule;
  let svc: typeof ServiceModule;
  let checkoutRepoModule: typeof CheckoutRepoModule;
  let plansRepoModule: typeof PlansRepoModule;
  let bookingsRepoModule: typeof BookingsRepoModule;
  let webhookModule: typeof WebhookModule;
  let rules: typeof RulesModule;
  let utils: typeof UtilsModule;
  let helper: typeof HelperModule;
  let generation: typeof GenerationModule;
  let scheduleRepoModule: typeof ScheduleRepoModule;

  let plans: PlansRepoModule.CustomerPlansRepository;
  let checkoutRepo: CheckoutRepoModule.PlanCheckoutRepository;
  let availability: FakeAvailability;
  let razorpay: FakeRazorpay;
  let service: ServiceModule.PlanCheckoutV2Service;
  let v2Config: ConfigModule.CapacityV2Config;
  const clock = { now: new Date('2026-12-22T04:30:00.000Z') };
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

    config = await import('../configs/capacity-v2.config');
    svc = await import('./plan-checkout-v2.service');
    checkoutRepoModule = await import('../repositories/plan-checkout.repository');
    plansRepoModule = await import('../repositories/customer-plans.repository');
    bookingsRepoModule = await import('../repositories/bookings.repository');
    webhookModule = await import('./razorpay-webhook.service');
    rules = await import('../domain/v2-visit-rules');
    utils = await import('@api-hub/utils');
    helper = await import('./plan-checkout-v2.test-helper');
    generation = await import('./visit-generation.service');
    scheduleRepoModule = await import('../repositories/plan-schedule.repository');
  });

  beforeEach(() => {
    clock.now = new Date('2026-12-22T04:30:00.000Z');
    v2Config = config.loadCapacityV2Config({ CAPACITY_ENGINE: 'v2', STAGE: 'dev' });
    plans = new plansRepoModule.CustomerPlansRepository();
    checkoutRepo = new checkoutRepoModule.PlanCheckoutRepository();
    availability = new helper.FakeAvailability(() => clock.now, 480);
    razorpay = new helper.FakeRazorpay();
    service = new svc.PlanCheckoutV2Service({
      plans,
      generation: new generation.VisitGenerationService({
        plans, schedules: new scheduleRepoModule.PlanScheduleRepository(() => 2), checkout: checkoutRepo, capacity: availability,
        config: () => v2Config, clock: () => clock.now,
      }),
      checkout: checkoutRepo,
      capacity: availability,
      razorpay: () => razorpay,
      bookings: new bookingsRepoModule.BookingsRepository(),
      config: () => v2Config,
      clock: () => clock.now,
    });
  });

  afterEach(() => {
    // Phase 3 audit invariant: bucket counters equal the sum of reservation balances.
    const balances = availability.balances();
    expect(balances.bucketHeld).toBe(balances.held);
    expect(balances.bucketSold).toBe(balances.sold);
    expect(balances.bucketRenewal).toBe(balances.renewal);
  });

  async function newPlan(overrides: Partial<CustomerPlanRecord> = {}): Promise<CustomerPlanRecord> {
    planSeq += 1;
    const planId = `PL-p4-${process.pid}-${planSeq}`;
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
      remainingVisits: 12,
      entitlements: [{ serviceId: 'exterior-wash', quantity: 12 }],
      includedServices: [{ name: 'Exterior wash', serviceKey: 'exterior-wash', categoryId: 'wash', visitsPerPeriod: 12, durationMinutes: 10 }],
      visitWindowId: 'morning',
      visitWindow: { visitWindowId: 'morning', label: 'Morning', startTime: '06:00', endTime: '10:00', preferredDays: ['MON', 'WED', 'FRI'], timezone: 'Asia/Kolkata' },
      location: { fulfilmentType: 'community', communityId: 'community-1', parkingBay: 'B-12' },
      pricingSnapshot: { totalAmount: 1999, totalMinor: 1999, currency: 'INR', packageId: 'pkg-monthly', offeringId: 'pkg-monthly', vehicleType: 'SEDAN', packageVersion: 3 },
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

  function initiate(plan: CustomerPlanRecord, key = 'checkout-1', provider: 'SANDBOX' | 'RAZORPAY' = 'SANDBOX') {
    return service.initiate({ plan, customerId: plan.customerId, idempotencyKey: key, provider });
  }

  async function reloadPlan(planId: string) {
    return (await plans.getPlan(planId))!;
  }

  const advanceMinutes = (minutes: number) => {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
  };

  async function exceptionsFor(planId: string) {
    const all = [
      ...await checkoutRepo.listExceptions('open', 100),
      ...await checkoutRepo.listExceptions('refundRequested', 100),
    ];
    return all.filter((exception) => exception.planId === planId);
  }

  it('E2E: 48 occurrences / 480 crew minutes held, paid, confirmed, materialized and activated exactly once', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan);
    expect(pending).toMatchObject({ checkoutState: 'paymentPending', status: 'PENDING', capacityEngine: 'v2' });
    expect(availability.held).toBe(480);
    expect((await service.disposition(pending.paymentId)).disposition).toBe('pending');

    const done = await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: `sandbox_${pending.paymentId}`, source: 'sandbox' });
    expect(done).toMatchObject({ checkoutState: 'completed', status: 'PAID' });
    expect(availability).toMatchObject({ held: 0, sold: 480, renewal: 360 });

    const visits = await plans.listVisits(plan.planId);
    expect(visits).toHaveLength(48);
    expect(new Set(visits.map((visit) => visit.visitId)).size).toBe(48);
    expect(visits.map((visit) => visit.ordinal)).toEqual(Array.from({ length: 48 }, (_, i) => i + 1));
    expect(visits.filter((visit) => visit.entitlementStatus === 'paid')).toHaveLength(12);
    expect(visits.filter((visit) => visit.entitlementStatus === 'renewalReserved')).toHaveLength(36);
    expect(visits.reduce((sum, visit) => sum + visit.durationMinutes, 0)).toBe(480);
    expect(visits.every((visit) => visit.status === 'SCHEDULED' && visit.assignmentStatus === 'ASSIGNED'
      && visit.crewAssignment?.crewId === 'crew-1' && visit.crewAssignment.assignedBy === 'capacityAllocation'
      && visit.allocatedCrewId === 'crew-1' && visit.serviceDate === visit.scheduleStartDate)).toBe(true);

    const activated = await reloadPlan(plan.planId);
    expect(activated).toMatchObject({
      status: 'AWAITING_FIRST_JOB',
      paymentStatus: 'PAID',
      capacityEngine: 'v2',
      paidBillingCycles: [1],
      billingCycleCount: 4,
      remainingVisits: 12,
      firstJobId: visits[0].visitId,
    });
    expect(activated.visitProgress?.totalVisits).toBe(12);
    expect(await checkoutRepo.getMaterializationJob(plan.planId, pending.manifestId!)).toMatchObject({ status: 'completed', expectedVisits: 48, writtenVisits: 48 });
    expect((await service.disposition(pending.paymentId)).disposition).toBe('captured');

    // Replays of every source converge without a second confirm or a second visit set.
    const confirmsBefore = availability.calls.filter((op) => op === 'confirm').length;
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: `sandbox_${pending.paymentId}`, source: 'sandbox' });
    await expect(initiate(plan)).resolves.toMatchObject({ paymentId: pending.paymentId, checkoutState: 'completed' });
    expect(availability.calls.filter((op) => op === 'confirm').length).toBe(confirmsBefore);
    expect(await plans.listVisits(plan.planId)).toHaveLength(48);
  });

  it('rejects a second plan when the 480-minute pool is sold out, without leaking a hold', async () => {
    const first = await newPlan();
    await initiate(first);
    const second = await newPlan();
    await expect(initiate(second, 'checkout-2')).rejects.toMatchObject({ code: 'CAPACITY_UNAVAILABLE', statusCode: 409 });
    const attemptId = (await reloadPlan(second.planId)).activeCheckoutAttemptId!;
    expect(await checkoutRepo.getAttempt(second.planId, attemptId)).toMatchObject({ checkoutState: 'failed', status: 'FAILED' });
    expect(availability.held).toBe(480);
  });

  it('EG-N06, N07 turning auto-renewal off keeps paid visits and gives back every later cycle once', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan);
    await expect(service.disableAutoRenew(await reloadPlan(plan.planId))).rejects.toMatchObject({ code: 'PLAN_NOT_PAID' });
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: `sandbox_${pending.paymentId}`, source: 'sandbox' });

    const stopped = await service.disableAutoRenew(await reloadPlan(plan.planId));
    expect(stopped).toMatchObject({ autoRenew: false, paidBillingCycles: [1], remainingVisits: 12 });
    const visits = await plans.listVisits(plan.planId);
    expect(visits.filter((visit) => visit.entitlementStatus === 'paid' && visit.status === 'SCHEDULED')).toHaveLength(12);
    expect(visits.filter((visit) => visit.entitlementStatus === 'released' && visit.status === 'CANCELLED')).toHaveLength(36);
    expect(availability).toMatchObject({ sold: 120, renewal: 0 });

    await expect(service.disableAutoRenew(await reloadPlan(plan.planId))).resolves.toMatchObject({ version: stopped.version });
  });

  const quotedDates = (start: string) => Array.from({ length: 12 }, (_, index) => ({
    serviceId: 'exterior-wash',
    serviceDate: new Date(Date.parse(`${start}T00:00:00Z`) + (index + 1) * 86_400_000).toISOString().slice(0, 10),
  }));

  it('plans from the requested start and the chosen day, and proceeds when the quoted dates still hold', async () => {
    const plan = await newPlan({ requestedStartDate: '2026-12-25', preferredServiceDay: 'FRI', quotedSchedule: quotedDates('2026-12-25') });
    await expect(initiate(plan)).resolves.toMatchObject({ checkoutState: 'paymentPending' });
    expect(availability.prepared[0]).toMatchObject({ planningStartDate: '2026-12-25', preferredDays: ['FRI'] });
  });

  it('EG-Q12 holds nothing and opens no payment when the quoted dates are gone', async () => {
    const plan = await newPlan({ quotedSchedule: quotedDates('2026-12-22') });
    availability.shiftDays = 7;
    await expect(initiate(plan)).rejects.toMatchObject({ code: 'QUOTE_SCHEDULE_CHANGED', statusCode: 409 });
    expect(availability.calls).not.toContain('hold');
    expect(availability.held).toBe(0);
    const attemptId = (await reloadPlan(plan.planId)).activeCheckoutAttemptId!;
    expect(await checkoutRepo.getAttempt(plan.planId, attemptId)).toMatchObject({ checkoutState: 'failed', status: 'FAILED' });
  });

  it('lets concurrent purchases use one quote exactly once', async () => {
    const quoteId = `QT-${process.pid}-${Date.now()}`;
    await plans.createQuote({
      quoteId, customerId: 'customer-q', offeringId: 'pkg-monthly', packageName: 'Wash', packageVersion: 3, vendorId: 'vendor-1',
      vehicleId: 'veh-1', vehicleType: 'SEDAN', communityId: 'community-1',
      visitWindow: { visitWindowId: 'morning', label: 'Morning', preferredDays: ['MON'] }, autoRenew: false, totalMinor: 1999, currency: 'INR',
      billingPeriod: 'monthly', timezone: 'Asia/Kolkata', startDate: '2026-12-22', billingCycles: [], occurrences: [],
      createdAt: clock.now.toISOString(), validUntil: '2026-12-22T04:40:00.000Z',
    });
    const template = await newPlan();
    const attempts = await Promise.allSettled(['a', 'b', 'c'].map((suffix) =>
      plans.createPlan({ ...template, planId: `${template.planId}-${suffix}`, customerId: 'customer-q', quoteId }, 'hash', `key-${quoteId}-${suffix}`)));
    expect(attempts.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    const stored = await plans.getQuote(quoteId);
    expect(await plans.getPlan(stored!.planId!)).not.toBeNull();
    expect(stored).not.toHaveProperty('expiresAt');
    // A stranger's transaction cannot consume it either.
    await expect(plans.createPlan({ ...template, planId: `${template.planId}-x`, customerId: 'stranger', quoteId }, 'hash', `key-${quoteId}-x`)).rejects.toThrow();
  });

  it('keeps one live attempt per plan: a second Idempotency-Key returns the attempt already holding capacity', async () => {
    const plan = await newPlan();
    const first = await initiate(plan, 'key-a');
    const second = await initiate(await reloadPlan(plan.planId), 'key-b');
    expect(second.paymentId).toBe(first.paymentId);
    expect(availability.calls.filter((op) => op === 'hold')).toHaveLength(1);
  });

  it('concurrent initiates with different keys hold capacity once', async () => {
    const plan = await newPlan();
    const results = await Promise.allSettled([initiate(plan, 'race-a'), initiate(plan, 'race-b')]);
    const ids = new Set(results.filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<PlanPaymentRecord>).value.paymentId));
    expect(ids.size).toBe(1);
    expect(availability.held).toBe(480);
    expect(availability.reservations.size).toBe(1);
  });

  it('Razorpay: client confirm, then the webhook for the same payment, activates once; a redelivered event is a no-op', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-1', 'RAZORPAY');
    expect(pending).toMatchObject({ checkoutState: 'paymentPending', providerOrderId: expect.stringMatching(/^order_/), checkoutKeyId: 'rzp_test_key' });
    expect(await checkoutRepo.findAttemptByOrder('RAZORPAY', pending.providerOrderId!)).toEqual({ planId: plan.planId, paymentId: pending.paymentId });

    const providerPaymentId = razorpay.pay(pending.providerOrderId!);
    expect(razorpay.verifyPaymentSignature({ orderId: pending.providerOrderId!, paymentId: providerPaymentId, signature: helper.paymentSignature(pending.providerOrderId!, providerPaymentId) })).toBe(true);
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId, source: 'clientConfirm' });

    const bookingPayments = { processVerifiedRazorpayWebhook: jest.fn() };
    const webhook = new webhookModule.RazorpayWebhookService(() => razorpay, checkoutRepo, () => service, bookingPayments);
    const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: providerPaymentId, order_id: pending.providerOrderId, amount: 1, notes: {} } } } });
    const headers = { 'X-Razorpay-Signature': helper.webhookSignature(raw), 'X-Razorpay-Event-Id': `evt-${plan.planId}` };
    await expect(webhook.handle({ body: raw, headers })).resolves.toEqual({ received: true });
    await expect(webhook.handle({ body: Buffer.from(raw).toString('base64'), isBase64Encoded: true, headers })).resolves.toEqual({ received: true, duplicate: true });
    await expect(webhook.handle({ body: raw, headers: { 'X-Razorpay-Signature': 'forged' } })).rejects.toMatchObject({ code: 'PAYMENT_SIGNATURE_INVALID', statusCode: 400 });
    expect(bookingPayments.processVerifiedRazorpayWebhook).not.toHaveBeenCalled();

    expect(await reloadPlan(plan.planId)).toMatchObject({ status: 'AWAITING_FIRST_JOB', paymentStatus: 'PAID' });
    expect(await plans.listVisits(plan.planId)).toHaveLength(48);
    expect(availability.calls.filter((op) => op === 'confirm')).toHaveLength(1);
  });

  it('concurrent client confirm and webhook for one payment apply it once', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-race', 'RAZORPAY');
    const providerPaymentId = razorpay.pay(pending.providerOrderId!);
    const capture = (source: 'clientConfirm' | 'webhook') => service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId, source });
    await Promise.allSettled([capture('clientConfirm'), capture('webhook'), capture('webhook')]);
    // Anything left mid-flight is finished by recovery.
    advanceMinutes(5);
    await service.recoverDue();
    expect(await checkoutRepo.getAttempt(plan.planId, pending.paymentId)).toMatchObject({ checkoutState: 'completed', providerPaymentId });
    expect(await plans.listVisits(plan.planId)).toHaveLength(48);
    expect(availability.sold).toBe(480);
    expect(await exceptionsFor(plan.planId)).toHaveLength(0);
  });

  it('a second captured payment for an already-paid attempt opens one duplicateCapture exception and no refund under manualReview', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-dup', 'RAZORPAY');
    const first = razorpay.pay(pending.providerOrderId!);
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: first, source: 'webhook' });
    const second = razorpay.pay(pending.providerOrderId!);
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: second, source: 'webhook' });
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: second, source: 'recovery' });
    const exceptions = await exceptionsFor(plan.planId);
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]).toMatchObject({ kind: 'duplicateCapture', status: 'open', providerPaymentId: second, policy: 'manualReview' });
    expect(razorpay.refunds).toHaveLength(0);
  });

  it('refuses a captured amount that differs from the attempt and records an amountMismatch exception', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-amt', 'RAZORPAY');
    const providerPaymentId = razorpay.pay(pending.providerOrderId!, { amount: 100 });
    await expect(service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId, source: 'webhook' }))
      .rejects.toMatchObject({ code: 'PAYMENT_AMOUNT_MISMATCH', statusCode: 409 });
    expect(await checkoutRepo.getAttempt(plan.planId, pending.paymentId)).toMatchObject({ checkoutState: 'paymentPending', status: 'PENDING' });
    expect((await exceptionsFor(plan.planId))[0]).toMatchObject({ kind: 'amountMismatch', amountMinor: 100 });
  });

  it('refuses a payment that belongs to another order', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-wrong', 'RAZORPAY');
    const other = await razorpay.createOrder({ amountPaise: pending.providerAmountMinor, currency: 'INR', receipt: 'someone-else', notes: {} });
    const foreign = razorpay.pay(other.id);
    await expect(service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: foreign, source: 'clientConfirm' }))
      .rejects.toMatchObject({ code: 'PAYMENT_ORDER_MISMATCH' });
  });

  it('definitive order rejection releases the hold, fails the attempt, and a new key starts a fresh attempt', async () => {
    const plan = await newPlan();
    razorpay.orderFaults.push('reject');
    await expect(initiate(plan, 'rz-rej', 'RAZORPAY')).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_REJECTED' });
    expect(availability.held).toBe(0);
    const failedId = (await reloadPlan(plan.planId)).activeCheckoutAttemptId!;
    expect(await checkoutRepo.getAttempt(plan.planId, failedId)).toMatchObject({ checkoutState: 'failed', lastErrorCode: 'PAYMENT_PROVIDER_REJECTED' });

    const retry = await initiate(await reloadPlan(plan.planId), 'rz-rej-2', 'RAZORPAY');
    expect(retry.paymentId).not.toBe(failedId);
    expect(retry.checkoutState).toBe('paymentPending');
    expect(availability.held).toBe(480);
  });

  it('order created but response lost: the replay adopts the existing order by receipt instead of creating another', async () => {
    const plan = await newPlan();
    razorpay.orderFaults.push('unknownCreated');
    await expect(initiate(plan, 'rz-lost', 'RAZORPAY')).rejects.toMatchObject({ code: 'CHECKOUT_PENDING_RECOVERY', statusCode: 503 });
    const attemptId = (await reloadPlan(plan.planId)).activeCheckoutAttemptId!;
    expect(await checkoutRepo.getAttempt(plan.planId, attemptId)).toMatchObject({ checkoutState: 'paymentOrderCreating' });
    expect((await service.disposition(attemptId)).disposition).toBe('unknown');

    const replay = await initiate(await reloadPlan(plan.planId), 'rz-lost', 'RAZORPAY');
    expect(replay).toMatchObject({ paymentId: attemptId, checkoutState: 'paymentPending' });
    expect(razorpay.orders.size).toBe(1);
    expect(razorpay.createOrderCalls).toBe(1);
  });

  it('order never created and customer gone: recovery finds no order by receipt, releases and expires', async () => {
    const plan = await newPlan();
    razorpay.orderFaults.push('unknownNotCreated');
    await expect(initiate(plan, 'rz-none', 'RAZORPAY')).rejects.toMatchObject({ code: 'CHECKOUT_PENDING_RECOVERY' });
    advanceMinutes(3);
    await service.recoverDue();
    const attemptId = (await reloadPlan(plan.planId)).activeCheckoutAttemptId!;
    expect(await checkoutRepo.getAttempt(plan.planId, attemptId)).toMatchObject({ checkoutState: 'expired', status: 'EXPIRED' });
    expect(availability.held).toBe(0);
    expect((await service.disposition(attemptId)).disposition).toBe('failed');
  });

  it('a capture that arrives after the attempt lost its order response is matched by receipt and credited', async () => {
    const plan = await newPlan();
    razorpay.orderFaults.push('unknownCreated');
    await expect(initiate(plan, 'rz-pay-lost', 'RAZORPAY')).rejects.toMatchObject({ code: 'CHECKOUT_PENDING_RECOVERY' });
    const attemptId = (await reloadPlan(plan.planId)).activeCheckoutAttemptId!;
    const [order] = [...razorpay.orders.values()];
    const providerPaymentId = razorpay.pay(order.id);
    await service.recordCapture({ planId: plan.planId, paymentId: attemptId, providerPaymentId, source: 'webhook' });
    expect(await checkoutRepo.getAttempt(plan.planId, attemptId)).toMatchObject({ checkoutState: 'completed', providerOrderId: order.id });
  });

  it('unpaid hold: Availability defers expiry while pending, Booking recovery releases after expiry, Availability then agrees', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-exp', 'RAZORPAY');
    advanceMinutes(16);
    const disposition = async (id: string) => (await service.disposition(id)).disposition;
    expect(await availability.runExpiryWorker(disposition)).toBe(0);
    expect(availability.held).toBe(480);

    await service.recoverDue();
    expect(await checkoutRepo.getAttempt(plan.planId, pending.paymentId)).toMatchObject({ checkoutState: 'expired', status: 'EXPIRED' });
    expect(availability.held).toBe(0);
    expect(await disposition(pending.paymentId)).toBe('failed');
  });

  it('an authorized-but-not-captured payment keeps the hold until the grace period ends', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-auth', 'RAZORPAY');
    razorpay.pay(pending.providerOrderId!, { status: 'authorized' });
    advanceMinutes(16);
    await service.recoverDue();
    expect(await checkoutRepo.getAttempt(plan.planId, pending.paymentId)).toMatchObject({ checkoutState: 'paymentPending' });
    expect(availability.held).toBe(480);
    advanceMinutes(31);
    await service.recoverDue();
    expect(await checkoutRepo.getAttempt(plan.planId, pending.paymentId)).toMatchObject({ checkoutState: 'expired' });
  });

  it('late payment after expiry: money is recorded, plan stays unpaid, manual review exception, no automatic refund', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-late', 'RAZORPAY');
    advanceMinutes(16);
    await service.recoverDue();
    const providerPaymentId = razorpay.pay(pending.providerOrderId!);
    const late = await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId, source: 'webhook' });
    expect(late).toMatchObject({ checkoutState: 'latePaymentRecovery', status: 'PAID' });
    expect(await reloadPlan(plan.planId)).toMatchObject({ status: 'PENDING_PAYMENT', paymentStatus: 'PENDING' });
    expect((await exceptionsFor(plan.planId))[0]).toMatchObject({ kind: 'latePayment', status: 'open', policy: 'manualReview' });
    expect(razorpay.refunds).toHaveLength(0);
    expect((await service.disposition(pending.paymentId)).disposition).toBe('captured');
    // The plan cannot start a second paid checkout while this money is under review.
    await expect(initiate(await reloadPlan(plan.planId), 'rz-late-2', 'RAZORPAY')).resolves.toMatchObject({ paymentId: pending.paymentId });
  });

  it('late payment under the approved refund policy refunds exactly once', async () => {
    v2Config = config.loadCapacityV2Config({ CAPACITY_ENGINE: 'v2', STAGE: 'dev', LATE_PAYMENT_RECOVERY_POLICY: 'refund', LATE_PAYMENT_REFUND_APPROVED: 'true' });
    const plan = await newPlan();
    const pending = await initiate(plan, 'rz-refund', 'RAZORPAY');
    advanceMinutes(16);
    await service.recoverDue();
    const providerPaymentId = razorpay.pay(pending.providerOrderId!);
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId, source: 'webhook' });
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId, source: 'recovery' });
    expect(razorpay.refunds).toEqual([expect.objectContaining({ paymentId: providerPaymentId, amount: pending.providerAmountMinor })]);
    const [exception] = await exceptionsFor(plan.planId);
    expect(exception).toMatchObject({ status: 'refundRequested', refundId: 'rfnd_1' });
  });

  it('capture on an expired Availability hold (confirm rejected) moves to late-payment recovery', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'sb-late');
    advanceMinutes(16);
    const result = await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: `sandbox_${pending.paymentId}`, source: 'sandbox' });
    expect(result).toMatchObject({ checkoutState: 'latePaymentRecovery', lastErrorCode: 'RESERVATION_EXPIRED' });
    expect(availability).toMatchObject({ held: 0, sold: 0 });
    expect(await plans.listVisits(plan.planId)).toHaveLength(0);
  });

  it('confirm outcome unknown after capture: recovery confirms idempotently and activates', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'sb-confirm');
    availability.faults.push({ op: 'confirm', mode: 'unknownAfter' });
    const captured = await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: `sandbox_${pending.paymentId}`, source: 'sandbox' });
    expect(captured).toMatchObject({ checkoutState: 'capacityConfirming', status: 'PAID' });
    expect((await service.disposition(pending.paymentId)).disposition).toBe('captured');
    advanceMinutes(1);
    await service.recoverDue();
    expect(await checkoutRepo.getAttempt(plan.planId, pending.paymentId)).toMatchObject({ checkoutState: 'completed' });
    expect(availability).toMatchObject({ held: 0, sold: 480, renewal: 360 });
  });

  it('prepare outcome unknown: the customer is told to retry, and the replay reuses the same manifest', async () => {
    const plan = await newPlan();
    availability.faults.push({ op: 'prepare', mode: 'unknownAfter' });
    await expect(initiate(plan, 'sb-prep')).rejects.toMatchObject({ code: 'CHECKOUT_PENDING_RECOVERY' });
    const replay = await initiate(await reloadPlan(plan.planId), 'sb-prep');
    expect(replay.checkoutState).toBe('paymentPending');
    expect(availability.manifests.size).toBe(1);
  });

  it('hold outcome unknown after applying: the replay adopts the same reservation instead of double-holding', async () => {
    const plan = await newPlan();
    availability.faults.push({ op: 'hold', mode: 'unknownAfter' });
    await expect(initiate(plan, 'sb-hold')).rejects.toMatchObject({ code: 'CHECKOUT_PENDING_RECOVERY' });
    expect(availability.held).toBe(480);
    const replay = await initiate(await reloadPlan(plan.planId), 'sb-hold');
    expect(replay.checkoutState).toBe('paymentPending');
    expect(availability.held).toBe(480);
    expect(availability.reservations.size).toBe(1);
  });

  it('refuses to open payment on a hold with less than the minimum remaining validity and releases it', async () => {
    v2Config = { ...v2Config, minHoldRemainingSeconds: 20 * 60 };
    const plan = await newPlan();
    await expect(initiate(plan, 'sb-short')).rejects.toMatchObject({ code: 'CHECKOUT_HOLD_EXPIRED', statusCode: 409 });
    expect(availability.held).toBe(0);
  });

  it('partial materialization: a crash after the first chunk is completed by recovery with no duplicates and one activation', async () => {
    v2Config = { ...v2Config, materializationChunkSize: 10 };
    const plan = await newPlan();
    const pending = await initiate(plan, 'sb-partial');
    const original = checkoutRepo.putVisitChunk.bind(checkoutRepo);
    let chunks = 0;
    const spy = jest.spyOn(checkoutRepo, 'putVisitChunk').mockImplementation(async (visits) => {
      chunks += 1;
      if (chunks === 2) throw new Error('Lambda timed out');
      return original(visits);
    });
    const captured = await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: `sandbox_${pending.paymentId}`, source: 'sandbox' });
    expect(captured.checkoutState).toBe('visitsMaterializing');
    expect(await plans.listVisits(plan.planId)).toHaveLength(10);
    expect(await reloadPlan(plan.planId)).toMatchObject({ status: 'PENDING_PAYMENT' });

    spy.mockRestore();
    advanceMinutes(1);
    await service.recoverDue();
    const visits = await plans.listVisits(plan.planId);
    expect(visits).toHaveLength(48);
    expect(new Set(visits.map((visit) => visit.visitId)).size).toBe(48);
    expect(await reloadPlan(plan.planId)).toMatchObject({ status: 'AWAITING_FIRST_JOB', paymentStatus: 'PAID' });
    await expect(checkoutRepo.activate({
      plan: await reloadPlan(plan.planId),
      expectedPlanVersion: (await reloadPlan(plan.planId)).version,
      attempt: (await checkoutRepo.getAttempt(plan.planId, pending.paymentId))!,
      expectedAttemptVersion: (await checkoutRepo.getAttempt(plan.planId, pending.paymentId))!.version!,
      job: (await checkoutRepo.getMaterializationJob(plan.planId, pending.manifestId!))!,
      outbox: { entityType: 'CustomerPlanActivationOutbox', eventId: 'dup', idempotencyKey: 'dup', correlationId: 'dup', payload: { activatedAt: clock.now.toISOString() } as never },
    })).rejects.toBeInstanceOf(utils.ConditionalWriteConflictError);
  });

  it('legacy createVisitsIfAbsent completes a partially written visit set instead of accepting it', async () => {
    const plan = await newPlan({ capacityEngine: undefined });
    const now = clock.now.toISOString();
    const visit = (ordinal: number): PackageVisitRecord => ({
      visitId: `VI-legacy-${plan.planId}-${ordinal}-${Math.random()}`, planId: plan.planId, customerId: plan.customerId, vendorId: 'vendor-1',
      serviceId: 'exterior-wash', serviceName: 'Exterior wash', sequence: ordinal, ordinal, status: 'UNSCHEDULED', durationMinutes: 10,
      scheduleHistory: [], entitlementConsumed: false, version: 1, createdAt: now, updatedAt: now,
    });
    await plans.createVisitsIfAbsent([visit(1), visit(2)]);
    const all = await plans.createVisitsIfAbsent([visit(1), visit(2), visit(3), visit(4)]);
    expect(all.map((row) => row.ordinal)).toEqual([1, 2, 3, 4]);
    expect(await plans.listVisits(plan.planId)).toHaveLength(4);
  });

  it('only paid visits may be delivered; sold allocation commitments remain unchanged', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'sb-gate');
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: `sandbox_${pending.paymentId}`, source: 'sandbox' });
    const visits = await plans.listVisits(plan.planId);
    const paid = visits.find((visit) => visit.entitlementStatus === 'paid')!;
    const reserved = visits.find((visit) => visit.entitlementStatus === 'renewalReserved')!;

    expect(() => rules.assertVisitDeliverable(paid)).not.toThrow();
    expect(() => rules.assertVisitDeliverable(reserved)).toThrow(expect.objectContaining({ code: 'VISIT_ENTITLEMENT_UNPAID' }));
    expect(() => rules.assertV2CommitmentUnchanged(paid, 'reschedule')).toThrow(expect.objectContaining({ code: 'ALLOCATION_TRANSFER_NOT_SUPPORTED' }));
  });

  it('renewal: paying cycle 2 makes its visits deliverable; releasing from cycle 3 returns capacity and cancels reserved visits', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'sb-renew');
    await service.recordCapture({ planId: plan.planId, paymentId: pending.paymentId, providerPaymentId: `sandbox_${pending.paymentId}`, source: 'sandbox' });

    const renewed = await service.confirmRenewalCycle({ planId: plan.planId, billingCycle: 2, confirmationReference: 'renewal-pay-2', idempotencyKey: 'renew-2' });
    expect(renewed).toMatchObject({ paidBillingCycles: [1, 2], remainingVisits: 24 });
    expect(availability).toMatchObject({ sold: 480, renewal: 240 });
    let visits = await plans.listVisits(plan.planId);
    expect(visits.filter((visit) => visit.entitlementStatus === 'paid')).toHaveLength(24);

    // Replay converges.
    await service.confirmRenewalCycle({ planId: plan.planId, billingCycle: 2, confirmationReference: 'renewal-pay-2', idempotencyKey: 'renew-2' });

    const released = await service.releaseRenewalCycles({ planId: plan.planId, fromBillingCycle: 3, reason: 'autoRenewDisabled', idempotencyKey: 'release-3' });
    expect(released.remainingVisits).toBe(24);
    expect(availability).toMatchObject({ sold: 240, renewal: 0 });
    visits = await plans.listVisits(plan.planId);
    const releasedVisits = visits.filter((visit) => visit.entitlementStatus === 'released');
    expect(releasedVisits).toHaveLength(24);
    expect(releasedVisits.every((visit) => visit.status === 'CANCELLED' && visit.cancelReason === 'renewal:autoRenewDisabled')).toBe(true);
    expect(visits.filter((visit) => visit.entitlementStatus === 'paid')).toHaveLength(24);
  });

  it('disposition for an unknown attempt is noPaymentInitiated', async () => {
    await expect(service.disposition('PY-does-not-exist')).resolves.toMatchObject({ disposition: 'noPaymentInitiated' });
  });

  it('sandbox failure releases the hold; the attempt is failed and a new key may retry', async () => {
    const plan = await newPlan();
    const pending = await initiate(plan, 'sb-fail');
    await expect(service.recordPaymentFailure({ planId: plan.planId, paymentId: pending.paymentId, cancelled: true }))
      .resolves.toMatchObject({ checkoutState: 'failed', status: 'CANCELLED' });
    expect(availability.held).toBe(0);
    const retry = await initiate(await reloadPlan(plan.planId), 'sb-fail-2');
    expect(retry.paymentId).not.toBe(pending.paymentId);
  });

  it('a capture for a plan another attempt already activated is held for review, never applied twice', async () => {
    const plan = await newPlan();
    const first = await initiate(plan, 'dup-plan-1');
    await service.recordCapture({ planId: plan.planId, paymentId: first.paymentId, providerPaymentId: `sandbox_${first.paymentId}`, source: 'sandbox' });
    // Simulate a stale attempt that captured independently (e.g. created before the first activated).
    const stale = (await checkoutRepo.getAttempt(plan.planId, first.paymentId))!;
    const ghost: PlanPaymentRecord = {
      ...stale,
      paymentId: `PY-ghost-${plan.planId}`,
      idempotencyKey: 'ghost',
      checkoutState: 'visitsMaterializing',
      providerPaymentId: 'sandbox_ghost',
      version: 1,
    };
    const { PutCommand } = await import('@aws-sdk/lib-dynamodb');
    await utils.ddbDocClient.send(new PutCommand({ TableName: TABLE, Item: checkoutRepoModule.toAttemptItem(ghost) }));
    const result = await service.advance(ghost, 'recovery');
    expect(result).toMatchObject({ checkoutState: 'latePaymentRecovery', lastErrorCode: 'PLAN_ALREADY_PAID' });
    expect((await exceptionsFor(plan.planId))[0]).toMatchObject({ kind: 'duplicateCapture' });
    expect(await plans.listVisits(plan.planId)).toHaveLength(48);
  });
});
