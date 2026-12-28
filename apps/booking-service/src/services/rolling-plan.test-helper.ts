import type { ServiceWeekday } from '@api-hub/event-platform';

import type { CapacityV2Config } from '../configs/capacity-v2.config';
import type { CapacityReservationGateway } from '../integrations/capacity-reservation.client';
import type { CustomerPlanRecord, PlanPaymentRecord } from '../types/customer-plan.types';
import type { VisitGenerationMessage } from '../types/plan-schedule.types';

/** Must run before any module that reads the table name. */
export function useLocalTable(name: string): { endpoint?: string; table: string } {
  const endpoint = process.env.BOOKING_DYNAMODB_LOCAL_ENDPOINT;
  const table = `${name}-${process.pid}-${Date.now()}`;
  if (endpoint) {
    Object.assign(process.env, {
      AWS_ENDPOINT_URL_DYNAMODB: endpoint, AWS_REGION: 'ap-south-1', AWS_ACCESS_KEY_ID: 'local', AWS_SECRET_ACCESS_KEY: 'local',
      DYNAMODB_TABLE_NAME: table, STAGE: 'dev',
    });
  }
  return { ...(endpoint ? { endpoint } : {}), table };
}

export async function createLocalTable(endpoint: string, table: string): Promise<void> {
  const { DynamoDBClient, CreateTableCommand, waitUntilTableExists } = await import('@aws-sdk/client-dynamodb');
  const client = new DynamoDBClient({ endpoint, region: 'ap-south-1', credentials: { accessKeyId: 'local', secretAccessKey: 'local' } });
  await client.send(new CreateTableCommand({
    TableName: table,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK', 'GSI3PK', 'GSI3SK', 'GSI4PK', 'GSI4SK']
      .map((name) => ({ AttributeName: name, AttributeType: 'S' as const })),
    KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
    GlobalSecondaryIndexes: [1, 2, 3, 4].map((n) => ({
      IndexName: `GSI${n}`,
      KeySchema: [{ AttributeName: `GSI${n}PK`, KeyType: 'HASH' as const }, { AttributeName: `GSI${n}SK`, KeyType: 'RANGE' as const }],
      Projection: { ProjectionType: 'ALL' as const },
    })),
  }));
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: table });
}

export interface WorldOptions {
  now: string;
  days?: ServiceWeekday[];
  cycles?: number;
  minutesPerVisit?: number;
  poolMinutes?: number;
  env?: NodeJS.ProcessEnv;
  /** Another Availability than the in-memory one. */
  capacity?: (clock: { now: Date }) => CapacityReservationGateway;
}

let planSeq = 0;

/** Real Booking services and repositories on DynamoDB Local; Availability, Razorpay and SQS in memory. */
export async function createWorld(options: WorldOptions) {
  const [config, checkoutModule, renewalsModule, generationModule, adoptionModule, lifecycleModule, checkoutRepo, plansRepo, scheduleRepo, bookingsRepo, fakes] = await Promise.all([
    import('../configs/capacity-v2.config'),
    import('./plan-checkout-v2.service'),
    import('./plan-renewals.service'),
    import('./visit-generation.service'),
    import('./plan-rolling-adoption.service'),
    import('./plan-lifecycle.service'),
    import('../repositories/plan-checkout.repository'),
    import('../repositories/customer-plans.repository'),
    import('../repositories/plan-schedule.repository'),
    import('../repositories/bookings.repository'),
    import('./plan-checkout-v2.test-helper'),
  ]);
  const days = options.days ?? ['TUE', 'FRI'];
  const clock = { now: new Date(options.now) };
  const settings = { current: undefined as unknown as CapacityV2Config };
  const configure = (env: NodeJS.ProcessEnv = {}) => {
    settings.current = config.loadCapacityV2Config({
      CAPACITY_ENGINE: 'v2', STAGE: 'dev', VISIT_GENERATION_STRATEGY: 'rollingGenerationV2', VISIT_GENERATION_SPREAD_MINUTES: '0',
      VISIT_GENERATION_SHARDS: '3', ...options.env, ...env,
    });
  };
  configure();
  const plans = new plansRepo.CustomerPlansRepository();
  const checkoutStore = new checkoutRepo.PlanCheckoutRepository();
  const schedules = new scheduleRepo.PlanScheduleRepository(() => settings.current.visitGeneration.shards);
  const availability = new fakes.FakeAvailability(() => clock.now, options.poolMinutes ?? 100_000, {
    cycles: options.cycles ?? 6, perCycle: 0, minutesPerVisit: options.minutesPerVisit ?? 10, days,
  });
  const capacity: CapacityReservationGateway = options.capacity?.(clock) ?? availability;
  const razorpay = new fakes.FakeRazorpay();
  const sent: VisitGenerationMessage[] = [];
  const shared = { plans, config: () => settings.current, clock: () => clock.now };
  const generation = new generationModule.VisitGenerationService({
    ...shared, schedules, checkout: checkoutStore, capacity,
    queue: () => ({ send: async (messages) => { sent.push(...messages); return 0; } }),
  });
  const checkout = new checkoutModule.PlanCheckoutV2Service({
    ...shared, checkout: checkoutStore, capacity, generation, razorpay: () => razorpay, bookings: new bookingsRepo.BookingsRepository(),
  });
  const renewals = new renewalsModule.PlanRenewalsService({ ...shared, checkout: checkoutStore, capacity, payments: checkout, exceptions: generation.exceptions });
  const adoption = new adoptionModule.PlanRollingAdoptionService({ ...shared, schedules, capacity, generation });
  const lifecycle = new lifecycleModule.PlanLifecycleService({ ...shared, checkout, generation, adoption });

  const plan = async (planId: string) => (await plans.getPlan(planId, { consistent: true }))!;
  const visits = async (planId: string) => plans.listVisits(planId, { consistent: true });
  const capture = (payment: PlanPaymentRecord) => checkout.recordCapture({
    planId: payment.planId, paymentId: payment.paymentId, providerPaymentId: razorpay.pay(payment.providerOrderId!), source: 'webhook',
  });

  /** Bought and paid through the real checkout. */
  async function buy(overrides: Partial<CustomerPlanRecord> = {}): Promise<CustomerPlanRecord> {
    planSeq += 1;
    const planId = `PL-rolling-${process.pid}-${planSeq}`;
    const at = clock.now.toISOString();
    const record: CustomerPlanRecord = {
      planId, customerId: `customer-${planSeq}`, vendorId: 'vendor-1', packageId: 'pkg-1', offeringId: 'pkg-1', vehicleId: `veh-${planSeq}`, vehicleType: 'SEDAN',
      status: 'PENDING_PAYMENT', paymentStatus: 'PENDING', billingPeriod: 'monthly', cadence: 'MONTHLY', remainingVisits: 8,
      entitlements: [{ serviceId: 'exterior-wash', quantity: 8 }],
      includedServices: [{
        name: 'Exterior wash', serviceKey: 'exterior-wash', categoryId: 'wash', visitsPerPeriod: 8, durationMinutes: options.minutesPerVisit ?? 10,
        recurrence: { frequency: 'weekly', interval: 1, visitsPerWeek: days.length, entitlementPolicy: 'everyOccurrence' },
      }],
      visitWindowId: 'morning',
      visitWindow: { visitWindowId: 'morning', label: 'Morning', startTime: '06:00', endTime: '10:00', preferredDays: [...days], timezone: 'Asia/Kolkata' },
      preferredServiceDays: [...days], offeredServiceDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'],
      location: { fulfilmentType: 'community', communityId: 'community-1', parkingBay: 'B-12' },
      pricingSnapshot: { totalAmount: 649, totalMinor: 649, currency: 'INR', packageId: 'pkg-1', offeringId: 'pkg-1', vehicleType: 'SEDAN', packageVersion: 3 },
      autoRenew: true, version: 1, createdAt: at, updatedAt: at, capacityEngine: 'v2', ...overrides,
    };
    await plans.createPlan(record, `hash-${planId}`, `key-${planId}`);
    const payment = await checkout.initiate({ plan: record, customerId: record.customerId, idempotencyKey: `buy-${planId}`, provider: 'RAZORPAY' });
    const paid = await capture(payment);
    if (paid.checkoutState !== 'completed') throw new Error(`Checkout ended as ${paid.checkoutState}`);
    return plan(planId);
  }

  async function renew(planId: string): Promise<PlanPaymentRecord> {
    const current = await plan(planId);
    return capture(await renewals.pay({ plan: current, idempotencyKey: `renew-${planId}-${current.paidBillingCycles!.length}`, provider: 'RAZORPAY' }));
  }

  /** What the minute worker does. */
  async function workers(): Promise<void> {
    await renewals.runDue(500);
    for (;;) {
      const { dispatched } = await generation.dispatchDue();
      if (dispatched === 0) return;
    }
  }

  return {
    clock, configure, plans, schedules, checkoutStore, availability, capacity, razorpay, sent, generation, checkout, renewals, adoption, lifecycle,
    plan, visits, buy, renew, capture, workers, at: (iso: string) => { clock.now = new Date(iso); },
  };
}

export type World = Awaited<ReturnType<typeof createWorld>>;
