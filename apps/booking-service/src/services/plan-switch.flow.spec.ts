/** Plan switching through the real service, over an in-memory plan store with version checks. */
import { ConditionalWriteConflictError, type LambdaRequest } from '@api-hub/utils';

import type { CatalogPackage } from '../integrations/catalog.client';
import type { CustomerPlanRecord, PlanPaymentRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { loadCapacityV2Config, resetCapacityV2ConfigForTests } from '../configs/capacity-v2.config';
import { CustomerPlansService } from './customer-plans.service';
import { PlanRenewalsService } from './plan-renewals.service';
import { PlanSwitchService } from './plan-switch.service';

const window = { visitWindowId: 'morning', label: 'Morning', startTime: '09:00', endTime: '12:00', preferredDays: ['MON', 'WED', 'FRI'] as const, timezone: 'Asia/Kolkata' };
const pkg = (id: string, price: number, extra: Partial<CatalogPackage> = {}): CatalogPackage => ({
  id, vendorId: 'vendor_1', fulfilmentVendorIds: ['vendor_1'], name: `Package ${id}`, active: true, billingPeriod: 'monthly', discountedPrice: price, currency: 'INR', version: 1,
  vehiclePricing: [{ vehicleType: 'SEDAN', price, durationMinutes: 120 }], vehicleTypes: ['SEDAN'],
  includedServices: [{ name: 'Wash', serviceKey: 'wash', categoryId: 'cat', visitsPerPeriod: 4, durationMinutes: 30 }],
  visitWindows: [{ ...window, preferredDays: [...window.preferredDays] }],
  items: [{ refId: 'wash', itemType: 'SERVICE', quantity: 4 }],
  communities: [{ communityId: 'comm_1', status: 'active', approvalStatus: 'approved' }],
  ...extra,
} as CatalogPackage);

/** Bought on 28 December 2026 and paid once, as DEV plans are: the month ends on 27 January. */
const legacyPlan = (overrides: Partial<CustomerPlanRecord> = {}): CustomerPlanRecord => ({
  planId: 'old', customerId: 'customer-1', vendorId: 'vendor_1', packageId: 'basic', offeringId: 'basic', packageName: 'Package basic',
  vehicleId: 'car-1', vehicleType: 'SEDAN', status: 'ACTIVE', paymentStatus: 'PAID', billingPeriod: 'monthly', cadence: 'MONTHLY', remainingVisits: 4,
  entitlements: [{ serviceId: 'wash', quantity: 4 }], includedServices: [], visitWindowId: 'morning', visitWindow: { ...window, preferredDays: [...window.preferredDays] },
  location: { fulfilmentType: 'community', communityId: 'comm_1' },
  pricingSnapshot: { totalAmount: 600, totalMinor: 600, currency: 'INR', packageId: 'basic', offeringId: 'basic', vehicleType: 'SEDAN' },
  autoRenew: false, version: 3, activatedAt: '2026-12-28T05:53:46.187Z', createdAt: '2026-12-28T05:50:00.000Z', updatedAt: '2026-12-28T05:53:46.187Z',
  ...overrides,
} as CustomerPlanRecord);

let env: NodeJS.ProcessEnv = {};
function setup(...seed: CustomerPlanRecord[]) {
  const clock = { now: new Date('2027-01-05T06:00:00.000Z') };
  const rows = new Map((seed.length ? seed : [legacyPlan()]).map((plan) => [plan.planId, plan]));
  const keys = new Map<string, { planId: string; requestHash: string }>();
  const payments: PlanPaymentRecord[] = [];
  const visits: PackageVisitRecord[] = [];
  const save = (next: CustomerPlanRecord, version: number) => {
    if (rows.get(next.planId)?.version !== version) throw new ConditionalWriteConflictError('version');
    rows.set(next.planId, next);
    return next;
  };
  const plans = {
    getPlan: async (id: string) => rows.get(id) ?? null,
    savePlan: async (next: CustomerPlanRecord, version: number) => save(next, version),
    getIdempotency: async (_customer: string, key: string) => keys.get(key) ?? null,
    createPlan: async (record: CustomerPlanRecord, requestHash: string, key: string, replaces?: { next: CustomerPlanRecord; expectedVersion: number }) => {
      if (keys.has(key)) throw new ConditionalWriteConflictError('key');
      if (replaces) save(replaces.next, replaces.expectedVersion);
      rows.set(record.planId, record);
      keys.set(key, { planId: record.planId, requestHash });
      return record;
    },
    listCustomerPlans: async () => [...rows.values()],
    listVisits: async (id: string) => visits.filter((visit) => visit.planId === id),
    listPayments: async (id: string) => payments.filter((payment) => payment.planId === id),
  };
  const catalog: Record<string, CatalogPackage> = { basic: pkg('basic', 600), premium: pkg('premium', 900), once: pkg('once', 200, { billingPeriod: 'oneTime' }) };
  const service = new CustomerPlansService(
    plans as any,
    { getVehicle: async (id: string) => ({ id, userId: 'customer-1', vehicleType: 'SEDAN' }) } as any,
    { getCheckoutEligibility: async () => ({ vendor: { vendorId: 'vendor_1', vendorName: 'V', status: 'ACTIVE', operationalStatus: 'ONLINE', communityIds: ['comm_1'] } }) } as any,
    {} as any,
    { getPackage: async ({ packageId }: { packageId: string }) => catalog[packageId] } as any,
    undefined, undefined, () => ({ view: async () => undefined }), undefined, undefined,
    new PlanSwitchService(plans as any, () => loadCapacityV2Config(env), () => clock.now),
  );
  const call = (body: unknown, planId?: string, key = 'key-1', customer = 'customer-1') => ({
    body, ...(planId ? { pathParameters: { planId } } : {}),
    context: { authContext: { userId: customer, roles: [], permissions: [], claims: {} }, authHeader: 'Bearer t' },
    event: { headers: { 'Idempotency-Key': key } },
  }) as unknown as LambdaRequest;
  return {
    rows, payments, visits, catalog,
    at: (iso: string) => { clock.now = new Date(iso); jest.setSystemTime(clock.now); },
    switchTo: (target: unknown, planId = 'old', customer?: string) => service.update(call({ switchTo: target }, planId, 'k', customer)),
    get: (planId = 'old') => service.get(call(undefined, planId)),
    list: async () => (await service.list(call(undefined))).items,
    buy: (body: Record<string, unknown> = {}, key?: string) => service.create(call({
      offeringId: 'premium', vehicleId: 'car-1', location: { fulfilmentType: 'community', communityId: 'comm_1' }, visitWindowId: 'morning',
      autoRenew: false, expectedPrice: { totalMinor: 900, currency: 'INR' }, replacesPlanId: 'old', ...body,
    }, undefined, key)),
    pay: (planId: string) => rows.set(planId, { ...rows.get(planId)!, paymentStatus: 'PAID', status: 'AWAITING_FIRST_JOB', activatedAt: clock.now.toISOString() }),
  };
}

const premium = { offeringId: 'premium', visitWindowId: 'morning' };

describe('plan switching', () => {
  beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }); jest.setSystemTime(new Date('2027-01-05T06:00:00.000Z')); });
  afterEach(() => jest.useRealTimers());

  it('schedules the new package for the end of the paid month and changes nothing today', async () => {
    const t = setup();
    const plan = await t.switchTo(premium);
    expect(plan.switch).toEqual({
      offeringId: 'premium', packageName: 'Package premium', visitWindowId: 'morning', totalMinor: 900, currency: 'INR',
      requestedAt: '2027-01-05T06:00:00.000Z', startsOn: '2027-01-28', payFrom: '2027-01-25', status: 'scheduled',
    });
    expect(plan).not.toHaveProperty('pendingSwitch');
    expect(plan).toMatchObject({ offeringId: 'basic', status: 'ACTIVE', remainingVisits: 4 });
    expect((await t.list())[0].switch).toEqual(plan.switch);
  });

  it('waits for a paid wash that was moved past the month', async () => {
    const t = setup();
    t.visits.push({ planId: 'old', status: 'SCHEDULED', serviceDate: '2027-02-03' } as PackageVisitRecord, { planId: 'old', status: 'COMPLETED', serviceDate: '2027-02-09' } as PackageVisitRecord);
    expect((await t.switchTo(premium)).switch).toMatchObject({ startsOn: '2027-02-04', payFrom: '2027-02-01' });
  });

  it('sells the new plan only near its start, once, and starting on that day', async () => {
    const t = setup();
    await t.switchTo(premium);
    await expect(t.buy()).rejects.toMatchObject({ code: 'SWITCH_NOT_DUE' });
    t.at('2027-01-25T06:00:00.000Z');
    expect((await t.get()).switch).toMatchObject({ status: 'paymentDue' });
    const bought = await t.buy({ requestedStartDate: '2027-01-26' });
    expect(bought).toMatchObject({ offeringId: 'premium', replacesPlanId: 'old', requestedStartDate: '2027-01-28', status: 'PENDING_PAYMENT', pricingSnapshot: { totalMinor: 900 } });
    expect((await t.buy({}, 'another-key')).planId).toBe(bought.planId);
    expect(t.rows.size).toBe(2);

    t.pay(bought.planId);
    expect((await t.get()).switch).toMatchObject({ status: 'paid', startsOn: '2027-01-28', newPlanId: bought.planId });
    await expect(t.switchTo(null)).rejects.toMatchObject({ code: 'SWITCH_ALREADY_PAID' });
    await expect(t.buy({}, 'third-key')).rejects.toMatchObject({ code: 'SWITCH_ALREADY_PAID' });
  });

  it('can be sold weeks ahead where the lead time is longer, as on dev', async () => {
    env = { PLAN_SWITCH_LEAD_DAYS: '62' };
    resetCapacityV2ConfigForTests(loadCapacityV2Config(env));
    try {
      const t = setup();
      expect((await t.switchTo(premium)).switch).toMatchObject({ status: 'paymentDue', startsOn: '2027-01-28' });
      expect(await t.buy()).toMatchObject({ requestedStartDate: '2027-01-28', status: 'PENDING_PAYMENT' });
    } finally {
      env = {};
      resetCapacityV2ConfigForTests(undefined);
    }
  });

  it('starts today when the customer pays after the month ended', async () => {
    const t = setup();
    await t.switchTo(premium);
    t.at('2027-02-10T06:00:00.000Z');
    expect(await t.buy()).toMatchObject({ requestedStartDate: '2027-02-10' });
  });

  it('can be undone until it is paid, and the withdrawn plan can no longer be paid', async () => {
    const t = setup();
    await t.switchTo(premium);
    t.at('2027-01-26T06:00:00.000Z');
    const bought = await t.buy();
    t.payments.push({ planId: bought.planId, status: 'PENDING', expiresAt: '2027-01-26T06:10:00.000Z' } as PlanPaymentRecord);
    await expect(t.switchTo(null)).rejects.toMatchObject({ code: 'SWITCH_PAYMENT_IN_PROGRESS' });
    t.at('2027-01-26T06:20:00.000Z');
    expect(await t.switchTo(null)).not.toHaveProperty('switch');
    expect(t.rows.get(bought.planId)?.status).toBe('CANCELLED');
    expect(t.rows.get('old')).not.toHaveProperty('pendingSwitch');
    await expect(t.buy({}, 'later')).rejects.toMatchObject({ code: 'SWITCH_NOT_REQUESTED' });
    await expect(t.switchTo(null)).resolves.toBeDefined();
  });

  it('never charges a price the customer did not confirm', async () => {
    const t = setup();
    await t.switchTo(premium);
    t.catalog.premium = pkg('premium', 1000);
    t.at('2027-01-26T06:00:00.000Z');
    await expect(t.buy()).rejects.toMatchObject({ code: 'PRICE_MISMATCH' });
    expect(t.rows.size).toBe(1);
    await expect(t.buy({ expectedPrice: { totalMinor: 1000, currency: 'INR' } })).resolves.toMatchObject({ pricingSnapshot: { totalMinor: 1000 } });
  });

  it('refuses a separate second plan for the car, but sells the switch', async () => {
    const t = setup();
    await expect(t.buy({ replacesPlanId: undefined })).rejects.toMatchObject({ code: 'CAR_ALREADY_HAS_PLAN' });
    expect(t.rows.size).toBe(1);
    await t.switchTo(premium);
    t.at('2027-01-26T06:00:00.000Z');
    await expect(t.buy()).resolves.toMatchObject({ replacesPlanId: 'old' });
    t.at('2027-02-10T06:00:00.000Z');
    await expect(t.buy({ replacesPlanId: undefined }, 'again')).resolves.toMatchObject({ status: 'PENDING_PAYMENT' });
  });

  it('handles a car that already has two plans', async () => {
    const second = legacyPlan({ planId: 'second', offeringId: 'premium', packageId: 'premium', activatedAt: '2026-12-31T12:09:18.623Z' });
    const t = setup(legacyPlan(), second);
    await expect(t.switchTo(premium)).rejects.toMatchObject({ code: 'SWITCH_TARGET_ALREADY_HELD' });
    // Once the other plan's paid month is over it no longer blocks the package.
    t.at('2027-02-05T06:00:00.000Z');
    expect((await t.switchTo(premium)).switch).toMatchObject({ startsOn: '2027-02-05', status: 'paymentDue' });
    expect(t.rows.get('second')).toEqual(second);
  });

  it.each([
    ['the same package', {}, { offeringId: 'basic', visitWindowId: 'morning' }, 'SWITCH_SAME_PACKAGE'],
    ['a one-time wash', {}, { offeringId: 'once', visitWindowId: 'morning' }, 'SWITCH_TARGET_NOT_A_PLAN'],
    ['an unpaid plan', { paymentStatus: 'PENDING', status: 'PENDING_PAYMENT' }, premium, 'PLAN_NOT_PAID'],
    ['a cancelled plan', { status: 'CANCELLED' }, premium, 'PLAN_CANCELLED'],
    ['an old plan written for six months', { autoRenew: true }, premium, 'PLAN_CHANGE_NOT_SUPPORTED'],
  ])('refuses %s', async (_name, overrides, target, code) => {
    await expect(setup(legacyPlan(overrides as Partial<CustomerPlanRecord>)).switchTo(target)).rejects.toMatchObject({ code });
  });

  it('refuses another customer, and another car', async () => {
    const t = setup();
    await expect(t.switchTo(premium, 'old', 'customer-2')).rejects.toThrow('Not authorized');
    await t.switchTo(premium);
    t.at('2027-01-26T06:00:00.000Z');
    await expect(t.buy({ vehicleId: 'car-2' })).rejects.toMatchObject({ code: 'SWITCH_MISMATCH' });
  });

  it('on a renewing V2 plan follows the last paid cycle and stops the old renewal', async () => {
    const v2 = legacyPlan({
      capacityEngine: 'v2', autoRenew: true, capacityReservationId: 'res', paidBillingCycles: [1, 2],
      billingCycles: [
        { billingCycle: 1, startDate: '2026-12-02', endDateExclusive: '2027-01-02' },
        { billingCycle: 2, startDate: '2027-01-02', endDateExclusive: '2027-02-02' },
        { billingCycle: 3, startDate: '2027-02-02', endDateExclusive: '2027-03-02' },
      ],
    });
    const t = setup(v2);
    expect((await t.switchTo(premium)).switch).toMatchObject({ startsOn: '2027-02-02', payFrom: '2027-01-30' });
    const renewals = new PlanRenewalsService({ config: () => loadCapacityV2Config({}) } as any);
    await expect(renewals.pay({ plan: t.rows.get('old')!, idempotencyKey: 'k', provider: 'SANDBOX' })).rejects.toMatchObject({ code: 'SWITCH_SCHEDULED' });
  });
});
