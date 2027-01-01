import type { CapacityQuoteRequest } from '@api-hub/event-platform';
import type { LambdaRequest } from '@api-hub/utils';

import { loadCapacityV2Config, resetCapacityV2ConfigForTests } from '../configs/capacity-v2.config';
import { CapacityReservationRejectedError } from '../integrations/capacity-reservation.client';
import type { CatalogPackage } from '../integrations/catalog.client';
import type { CustomerPlanRecord } from '../types/customer-plan.types';
import type { PlanQuoteRecord } from '../types/plan-quote.types';
import { CustomerPlansService } from './customer-plans.service';

const NOW = '2027-01-01T04:00:00.000Z';

const weekendWash = (): CatalogPackage => ({
  id: 'pkg_weekend', name: 'Weekend Full Wash', active: true, billingPeriod: 'monthly', discountedPrice: 1200, currency: 'INR', version: 2,
  fulfilmentVendorIds: ['vendor_1'],
  vehiclePricing: [{ vehicleType: 'SEDAN', price: 1200, durationMinutes: 120 }],
  vehicleTypes: ['SEDAN'],
  includedServices: [{ name: 'Full Wash', serviceKey: 'full_wash', categoryId: 'cat', visitsPerPeriod: 4, durationMinutes: 30 }],
  visitWindows: [{ visitWindowId: 'weekend', label: 'Weekend', startTime: '06:00', endTime: '18:00', preferredDays: ['SAT', 'SUN'], timezone: 'Asia/Kolkata' }],
  items: [{ refId: 'full_wash', itemType: 'SERVICE', quantity: 4 }],
});

const selection = {
  offeringId: 'pkg_weekend', vehicleId: 'veh_1', location: { fulfilmentType: 'community', communityId: 'comm_1' },
  visitWindowId: 'weekend', preferredServiceDay: 'SATURDAY', requestedStartDate: '2027-01-02', autoRenew: true,
};
const purchase = { ...selection, expectedPrice: { totalMinor: 1200, currency: 'INR' } };

const request = (body: unknown, customerId = 'customer-1', key = 'idem-1') => ({
  body,
  context: { authContext: { userId: customerId, roles: [], permissions: [], claims: {} }, authHeader: 'Bearer token' },
  event: { headers: { 'Idempotency-Key': key } },
}) as unknown as LambdaRequest;

const SATURDAYS = ['2027-01-02', '2027-01-09', '2027-01-16', '2027-01-23'];

function setup(engine: 'v2' | 'legacy' = 'v2') {
  resetCapacityV2ConfigForTests(loadCapacityV2Config({ STAGE: 'dev', CAPACITY_ENGINE: engine }));
  const quotes = new Map<string, PlanQuoteRecord>();
  const created: CustomerPlanRecord[] = [];
  const pkg = weekendWash();
  const asked: CapacityQuoteRequest[] = [];
  const capacity = {
    quote: jest.fn(async (input: CapacityQuoteRequest) => {
      asked.push(input);
      return {
        offeringId: input.offeringId, offeringRevision: 2,
        visitWindow: { visitWindowId: 'weekend', label: 'Weekend', allDay: false, preferredDays: ['SAT'] },
        timezone: 'Asia/Kolkata', billingPeriod: 'monthly', autoRenew: input.autoRenew,
        planningStartDate: input.planningStartDate, planningEndDateExclusive: '2027-03-02',
        billingCycles: [
          { billingCycle: 1, startDate: '2027-01-02', endDateExclusive: '2027-02-02' },
          { billingCycle: 2, startDate: '2027-02-02', endDateExclusive: '2027-03-02' },
        ],
        occurrences: [...SATURDAYS, '2027-02-06', '2027-02-13', '2027-02-20', '2027-02-27'].map((serviceDate, index) => ({
          billingCycle: index < 4 ? 1 : 2, cycleOccurrence: (index % 4) + 1, serviceId: 'full_wash', serviceDate, durationMinutes: 30,
        })),
        totalServiceOccurrences: 8,
      };
    }),
  };
  const plans = {
    listCustomerPlans: jest.fn(async () => []),
    getIdempotency: jest.fn(async () => null),
    getQuote: jest.fn(async (id: string) => quotes.get(id) ?? null),
    createQuote: jest.fn(async (record: PlanQuoteRecord) => { quotes.set(record.quoteId, record); }),
    createPlan: jest.fn(async (record: CustomerPlanRecord) => {
      created.push(record);
      if (record.quoteId) quotes.set(record.quoteId, { ...quotes.get(record.quoteId)!, planId: record.planId });
      return record;
    }),
  };
  const service = new CustomerPlansService(
    plans as never,
    { getVehicle: async (vehicleId: string) => ({ id: vehicleId, userId: 'customer-1', vehicleType: 'SEDAN' }) } as never,
    { getCheckoutEligibility: async () => ({ vendor: { vendorId: 'vendor_1', status: 'ACTIVE', operationalStatus: 'ONLINE', communityIds: ['comm_1'] } }) } as never,
    {} as never,
    { getPackage: async () => pkg } as never,
    () => capacity as never,
  );
  return { service, quotes, created, pkg, asked, capacity };
}

beforeEach(() => { jest.useFakeTimers({ now: new Date(NOW) }); });
afterEach(() => { jest.useRealTimers(); resetCapacityV2ConfigForTests(); });

describe('schedule quote', () => {
  it('EG-Q01 returns exactly four dated Saturdays for the paid cycle and later cycles separately', async () => {
    const t = setup();
    const quote = await t.service.createQuote(request(selection));
    expect(quote).toMatchObject({
      totalMinor: 1200, currency: 'INR', packageVersion: 2, preferredServiceDay: 'SAT', timezone: 'Asia/Kolkata',
      billingCycle: { startDate: '2027-01-02', endDateExclusive: '2027-02-02' },
      availabilityStatus: 'available', reservationRequired: true, expiresAt: '2027-01-01T04:10:00.000Z',
    });
    expect(quote.schedule.map((visit) => visit.serviceDate)).toEqual(SATURDAYS);
    expect(quote.renewalPreview).toHaveLength(1);
    expect(t.asked[0]).toMatchObject({ planningStartDate: '2027-01-02', preferredDays: ['SAT'], offeringRevision: 2, vehicleType: 'SEDAN' });
    expect(t.created).toHaveLength(0);
  });

  it('exposes no vendor or crew identity', async () => {
    const quote = await setup().service.createQuote(request(selection));
    expect(JSON.stringify(quote)).not.toMatch(/vendor|crew|pool/i);
  });

  it('EG-Q06 passes a capacity refusal through and stores nothing', async () => {
    const t = setup();
    t.capacity.quote.mockRejectedValue(new CapacityReservationRejectedError({ code: 'CAPACITY_UNAVAILABLE', message: 'full', statusCode: 409 }));
    await expect(t.service.createQuote(request(selection))).rejects.toMatchObject({ code: 'CAPACITY_UNAVAILABLE' });
    expect(t.quotes.size).toBe(0);
  });

  it('EG-Q07 names the other days that can be booked', async () => {
    const t = setup();
    const answer = t.capacity.quote.getMockImplementation()!;
    t.capacity.quote.mockImplementation(async (input) => {
      if (input.preferredDays?.[0] === 'SAT') throw new CapacityReservationRejectedError({ code: 'CAPACITY_UNAVAILABLE', message: 'full', statusCode: 409 });
      return answer(input);
    });
    await expect(t.service.createQuote(request(selection))).rejects.toMatchObject({
      code: 'CAPACITY_UNAVAILABLE',
      statusCode: 409,
      details: [{ code: 'ALTERNATIVE_SERVICE_DAY', field: 'preferredServiceDay', message: 'SUN' }],
    });
    expect(t.quotes.size).toBe(0);
  });

  it.each([
    ['a day outside the window', { preferredServiceDay: 'MON' }, 'SERVICE_DAY_NOT_OFFERED'],
    ['a past start', { requestedStartDate: '2026-12-31' }, 'START_DATE_NOT_PERMITTED'],
    ['a start beyond the limit', { requestedStartDate: '2027-01-09' }, 'START_DATE_NOT_PERMITTED'],
  ])('refuses %s', async (_label, change, code) => {
    await expect(setup().service.createQuote(request({ ...selection, ...change }))).rejects.toMatchObject({ code });
  });

  it.each([{ preferredServiceDay: 'FUNDAY' }, { requestedStartDate: '2027-02-30' }, { durationMinutes: 5 }, { totalMinor: 1 }])(
    'rejects invalid or client-priced input %p',
    async (change) => {
      await expect(setup().service.createQuote(request({ ...selection, ...change }))).rejects.toThrow('validation');
    },
  );

  it('says so when the community still uses the legacy engine', async () => {
    await expect(setup('legacy').service.createQuote(request(selection))).rejects.toMatchObject({ code: 'QUOTE_NOT_SUPPORTED' });
  });

  it('refuses auto-renewal when the package does not support it', async () => {
    const t = setup();
    t.pkg.autoRenewSupported = false;
    await expect(t.service.createQuote(request(selection))).rejects.toMatchObject({ code: 'AUTO_RENEW_NOT_SUPPORTED' });
    await expect(t.service.create(request(purchase))).rejects.toMatchObject({ code: 'AUTO_RENEW_NOT_SUPPORTED' });
    await expect(t.service.createQuote(request({ ...selection, autoRenew: false }))).resolves.toBeDefined();
  });
});

describe('packages washed several times a week', () => {
  const tuesFri = () => {
    const t = setup();
    t.pkg.visitWindows![0].preferredDays = ['MON', 'TUE', 'FRI'];
    t.pkg.includedServices![0] = { ...t.pkg.includedServices![0], visitsPerPeriod: 8, recurrence: { frequency: 'weekly', interval: 1, visitsPerWeek: 2, entitlementPolicy: 'everyOccurrence' } };
    return t;
  };
  const wanted = { offeringId: 'pkg_weekend', vehicleId: 'veh_1', location: selection.location, visitWindowId: 'weekend', autoRenew: true };

  it('tells the customer how many washes, on which days and at what price before buying', async () => {
    const t = tuesFri();
    const quote = await t.service.createQuote(request({ ...wanted, preferredServiceDays: ['FRI', 'TUESDAY'] }));
    expect(t.asked[0].preferredDays).toEqual(['TUE', 'FRI']);
    expect(quote).toMatchObject({
      totalMinor: 1200, preferredServiceDays: ['TUE', 'FRI'],
      entitlements: [{ serviceKey: 'full_wash', name: 'Full Wash', entitlementPolicy: 'everyOccurrence', visitsInBillingCycle: 4, recurrence: { visitsPerWeek: 2, everyWeeks: 1 } }],
    });
    const plan = await t.service.create(request({ ...wanted, quoteId: quote.quoteId, expectedPrice: { totalMinor: 1200, currency: 'INR' } }));
    expect(plan).toMatchObject({ preferredServiceDays: ['TUE', 'FRI'], includedServices: [{ recurrence: { visitsPerWeek: 2, entitlementPolicy: 'everyOccurrence' } }] });
  });

  it('says a package without a rule has a fixed number', async () => {
    expect((await setup().service.createQuote(request(selection))).entitlements).toEqual([
      { serviceKey: 'full_wash', name: 'Full Wash', entitlementPolicy: 'fixedPerBillingCycle', visitsInBillingCycle: 4 },
    ]);
  });

  it('refuses one wrong day among several, and two different forms of the choice', async () => {
    const t = tuesFri();
    await expect(t.service.createQuote(request({ ...wanted, preferredServiceDays: ['TUE', 'SUN'] }))).rejects.toMatchObject({ code: 'SERVICE_DAY_NOT_OFFERED' });
    await expect(t.service.createQuote(request({ ...wanted, preferredServiceDay: 'MON', preferredServiceDays: ['TUE', 'FRI'] }))).rejects.toThrow('validation');
  });
});

function withoutScheduleChoice(body: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'preferredServiceDay' && key !== 'requestedStartDate'));
}

describe('plan creation from a quote', () => {
  it('EG-Q07 keeps the accepted day, start and dates on the plan', async () => {
    const t = setup();
    const { quoteId } = await t.service.createQuote(request(selection));
    const rest = withoutScheduleChoice(purchase);
    const plan = await t.service.create(request({ ...rest, quoteId }));
    expect(plan).toMatchObject({ quoteId, preferredServiceDay: 'SAT', requestedStartDate: '2027-01-02', visitWindow: { preferredDays: ['SAT'] } });
    expect(t.created[0].quotedSchedule).toEqual(SATURDAYS.map((serviceDate) => ({ serviceId: 'full_wash', serviceDate })));
  });

  it('EG-Q08 refuses an expired quote', async () => {
    const t = setup();
    const { quoteId } = await t.service.createQuote(request(selection));
    jest.setSystemTime(new Date('2027-01-01T04:10:00.000Z'));
    await expect(t.service.create(request({ ...purchase, quoteId }))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
  });

  it('EG-Q09 hides a quote from other customers', async () => {
    const t = setup();
    const { quoteId } = await t.service.createQuote(request(selection));
    await expect(t.service.create(request({ ...purchase, quoteId }, 'customer-2'))).rejects.toMatchObject({ code: 'QUOTE_NOT_FOUND', statusCode: 404 });
  });

  it('refuses a second plan from the same quote', async () => {
    const t = setup();
    const { quoteId } = await t.service.createQuote(request(selection));
    await t.service.create(request({ ...purchase, quoteId }));
    await expect(t.service.create(request({ ...purchase, quoteId }, 'customer-1', 'idem-2'))).rejects.toMatchObject({ code: 'QUOTE_ALREADY_USED' });
  });

  it.each([
    ['vehicle', { vehicleId: 'veh_2' }],
    ['day', { preferredServiceDay: 'SUN' }],
    ['renewal choice', { autoRenew: false }],
    ['community', { location: { fulfilmentType: 'community', communityId: 'comm_2' } }],
  ])('refuses a different %s than quoted', async (_label, change) => {
    const t = setup();
    const { quoteId } = await t.service.createQuote(request(selection));
    await expect(t.service.create(request({ ...purchase, ...change, quoteId }))).rejects.toMatchObject({ code: 'QUOTE_MISMATCH' });
  });

  it('EG-Q10 refuses when the package version or price moved', async () => {
    const t = setup();
    const { quoteId } = await t.service.createQuote(request(selection));
    t.pkg.vehiclePricing[0].price = 1300;
    await expect(t.service.create(request({ ...purchase, quoteId }))).rejects.toMatchObject({ code: 'QUOTE_VERSION_CONFLICT' });
    t.pkg.vehiclePricing[0].price = 1200;
    t.pkg.version = 3;
    await expect(t.service.create(request({ ...purchase, quoteId }))).rejects.toMatchObject({ code: 'QUOTE_VERSION_CONFLICT' });
  });

  it('still creates plans without a quote, day or start date', async () => {
    const t = setup();
    const rest = withoutScheduleChoice(purchase);
    const plan = await t.service.create(request(rest));
    expect(plan.visitWindow.preferredDays).toEqual(['SAT', 'SUN']);
    expect(plan).not.toHaveProperty('quoteId');
    expect(plan).not.toHaveProperty('requestedStartDate');
  });
});

describe('turning auto-renewal off', () => {
  const planRequest = (customerId = 'customer-1') => ({ ...request({}, customerId), pathParameters: { planId: 'plan-1' } }) as unknown as LambdaRequest;
  const withPlan = (overrides: Partial<CustomerPlanRecord>) => {
    const plan = { planId: 'plan-1', customerId: 'customer-1', autoRenew: true, capacityEngine: 'v2', ...overrides } as CustomerPlanRecord;
    const disable = jest.fn(async (current: CustomerPlanRecord) => ({ ...current, autoRenew: false }));
    const service = new CustomerPlansService(
      { getPlan: async () => plan } as never, {} as never, {} as never, {} as never, {} as never, undefined, () => ({ disableAutoRenew: disable }),
    );
    return { service, disable };
  };

  it('is allowed for the owner only', async () => {
    const { service, disable } = withPlan({});
    await expect(service.disableAutoRenew(planRequest('customer-2'))).rejects.toMatchObject({ statusCode: 403 });
    expect(disable).not.toHaveBeenCalled();
    await expect(service.disableAutoRenew(planRequest())).resolves.toMatchObject({ autoRenew: false });
  });

  it('does nothing when it is already off and refuses legacy plans', async () => {
    const off = withPlan({ autoRenew: false });
    await off.service.disableAutoRenew(planRequest());
    expect(off.disable).not.toHaveBeenCalled();
    await expect(withPlan({ capacityEngine: undefined }).service.disableAutoRenew(planRequest())).rejects.toMatchObject({ code: 'AUTO_RENEW_CHANGE_NOT_SUPPORTED' });
  });
});

describe('changing a plan', () => {
  const plan = { planId: 'plan-1', customerId: 'customer-1', status: 'ACTIVE', capacityEngine: 'v2' } as CustomerPlanRecord;
  const ask = (body: unknown, userId = 'customer-1', roles: string[] = []) => ({
    body, pathParameters: { planId: 'plan-1' }, event: { headers: {} }, context: { authContext: { userId, roles, permissions: [], claims: {} } },
  }) as unknown as LambdaRequest;
  const build = () => {
    const cancel = jest.fn(async () => ({ ...plan, status: 'CANCELLED', cancellation: { requestedAt: 'x', requestedBy: 'customer', actorId: 'customer-1', effectiveDate: '2027-01-02' } }) as CustomerPlanRecord);
    const changeServiceDays = jest.fn(async () => plan);
    const service = new CustomerPlansService({ getPlan: async (id: string) => (id === 'plan-1' ? plan : null) } as never, {} as never, {} as never, {} as never, {} as never,
      undefined, undefined, undefined, () => ({ cancel, changeServiceDays }));
    return { service, cancel, changeServiceDays };
  };

  it('is for the owner or an administrator, and never shows who asked', async () => {
    const { service, cancel } = build();
    await expect(service.update(ask({ status: 'CANCELLED' }, 'customer-2'))).rejects.toMatchObject({ statusCode: 403 });
    expect(cancel).not.toHaveBeenCalled();
    const answer = await service.update(ask({ status: 'CANCELLED', reason: 'moving' }));
    expect(cancel).toHaveBeenLastCalledWith(plan, { type: 'customer', id: 'customer-1' }, 'moving');
    expect(answer.cancellation).toEqual({ requestedAt: 'x', requestedBy: 'customer', effectiveDate: '2027-01-02' });
    await service.update(ask({ status: 'CANCELLED' }, 'admin-1', ['ADMIN']));
    expect(cancel).toHaveBeenLastCalledWith(plan, { type: 'admin', id: 'admin-1' }, undefined);
  });

  it('takes exactly one kind of change', async () => {
    const { service, cancel, changeServiceDays } = build();
    await service.update(ask({ preferredServiceDays: ['SAT', 'WED', 'SAT'] }));
    expect(changeServiceDays).toHaveBeenCalledWith(plan, ['WED', 'SAT']);
    for (const body of [{}, { status: 'ACTIVE' }, { status: 'CANCELLED', preferredServiceDays: ['SAT'] }, { preferredServiceDays: [] }, { preferredServiceDays: ['SAT'], customerId: 'x' }]) {
      await expect(service.update(ask(body))).rejects.toThrow('validation');
    }
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe('plans needing attention', () => {
  const exception = (planId: string, kind: string, vendorId = 'v-1') => ({ planId, vendorId, communityId: 'c-1', kind, status: 'open', code: 'X', message: 'm', occurrences: 1, openedAt: 'a', updatedAt: 'a' });
  const listExceptions = jest.fn(async () => ({
    items: [exception('p-1', 'coverageMissing'), exception('p-1', 'visitMismatch'), exception('p-2', 'coverageMissing', 'v-2')], lastEvaluatedKey: { PK: 'next' },
  }));
  const service = new CustomerPlansService({ getPlan: async (planId: string) => ({ planId, customerId: 'c', version: 1 }) } as never, {} as never, {} as never, {} as never, {} as never,
    undefined, undefined, undefined, undefined, () => ({ listExceptions }) as never);
  const ask = (query: Record<string, string>, roles = ['ADMIN']) => ({ queryStringParameters: query, event: { headers: {} }, context: { authContext: { userId: 'a-1', roles, permissions: [], claims: {} } } }) as unknown as LambdaRequest;

  it('lists each plan once with all its open problems, for administrators only', async () => {
    const page = await service.listAdmin(ask({ exceptions: 'open', vendorId: 'v-1' }));
    expect(page.items).toEqual([expect.objectContaining({ planId: 'p-1', openExceptions: [expect.objectContaining({ kind: 'coverageMissing' }), expect.objectContaining({ kind: 'visitMismatch' })] })]);
    await service.listAdmin(ask({ exceptions: 'open', cursor: page.nextCursor! }));
    expect(listExceptions).toHaveBeenLastCalledWith({ status: 'open', limit: 50, startKey: { PK: 'next' } });
    await expect(service.listAdmin(ask({ exceptions: 'all' }))).rejects.toThrow('exceptions');
    await expect(service.listAdmin(ask({ exceptions: 'open' }, []))).rejects.toMatchObject({ statusCode: 403 });
  });
});
