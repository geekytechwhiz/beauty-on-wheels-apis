import type { CustomerPlanRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { assertCarHasNoPlan, type CarPurchase } from './one-plan-per-car';

/** Paid once on 28 December 2026: the month ends on 27 January. */
const held = (overrides: Partial<CustomerPlanRecord> = {}): CustomerPlanRecord => ({
  planId: 'held', customerId: 'c', vehicleId: 'car-1', offeringId: 'basic', status: 'ACTIVE', paymentStatus: 'PAID', billingPeriod: 'monthly',
  autoRenew: false, remainingVisits: 4, entitlements: [{ serviceId: 'wash', quantity: 4 }], visitWindow: { timezone: 'Asia/Kolkata' },
  activatedAt: '2026-12-28T05:53:46.187Z', createdAt: '2026-12-28T05:50:00.000Z', ...overrides,
} as CustomerPlanRecord);
const v2 = (overrides: Partial<CustomerPlanRecord> = {}) => held({
  capacityEngine: 'v2', autoRenew: true, paidBillingCycles: [1],
  billingCycles: [{ billingCycle: 1, startDate: '2026-12-28', endDateExclusive: '2027-01-28' }] as CustomerPlanRecord['billingCycles'], ...overrides,
});
const check = (plans: CustomerPlanRecord[], purchase: Partial<CarPurchase> = {}, day = '2027-01-05', visits: Partial<PackageVisitRecord>[] = []) =>
  assertCarHasNoPlan(
    { listCustomerPlans: async () => plans, listVisits: async () => visits as PackageVisitRecord[] },
    { customerId: 'c', vehicleId: 'car-1', billingPeriod: 'monthly', ...purchase },
    new Date(`${day}T06:00:00.000Z`),
  );
const switching = held({ pendingSwitch: { offeringId: 'premium', requestedAt: '2027-01-02T00:00:00.000Z', successorPlanId: 'next' } as CustomerPlanRecord['pendingSwitch'] });
const switched = { planId: 'next', replacesPlanId: 'held', requestedStartDate: '2027-01-28' };

describe('one plan per car', () => {
  it.each<[string, Parameters<typeof check>]>([
    ['a current plan', [[held()]]],
    ['a plan paid for a later start', [[held({ requestedStartDate: '2027-01-08', activatedAt: '2027-01-05T00:00:00.000Z' })]]],
    ['a start before the plan ends', [[held()], { requestedStartDate: '2027-01-27' }, '2027-01-25']],
    ['a wash still open after the month', [[held()], {}, '2027-01-29', [{ status: 'SCHEDULED', serviceDate: '2027-02-03' }]]],
    ['an old six month plan', [[held({ autoRenew: true })], {}, '2027-03-01']],
    ['a renewing plan, whatever the start', [[v2()], { requestedStartDate: '2027-01-28' }, '2027-01-25']],
    ['a renewal that can still be paid', [[v2()], {}, '2027-01-30']],
    ['a plan bought after the switch was asked for', [[switching, held({ planId: 'late', activatedAt: '2027-01-03T00:00:00.000Z' })], switched]],
  ])('refuses %s', async (_name, args) => {
    await expect(check(...args)).rejects.toMatchObject({ code: 'CAR_ALREADY_HAS_PLAN' });
  });

  it.each<[string, Parameters<typeof check>]>([
    ['another car', [[held({ vehicleId: 'car-2' })]]],
    ['an unpaid order', [[held({ status: 'PENDING_PAYMENT', paymentStatus: 'PENDING', activatedAt: undefined })]]],
    ['paying the order itself', [[held({ status: 'PENDING_PAYMENT', paymentStatus: 'PENDING' })], { planId: 'held' }]],
    ['an ended plan', [[held()], {}, '2027-01-28']],
    ['a start on the day the plan ends', [[held()], { requestedStartDate: '2027-01-28' }, '2027-01-25']],
    ['a cancelled plan', [[held({ status: 'CANCELLED' })]]],
    ['a plan with every wash used', [[held({ remainingVisits: 0 })], {}, '2027-01-05', [{ status: 'COMPLETED', serviceDate: '2027-01-04' }]]],
    ['a renewal that lapsed', [[v2()], {}, '2027-02-01']],
    ['buying a one-time wash', [[held()], { billingPeriod: 'oneTime' }]],
    ['holding a one-time wash', [[held({ billingPeriod: 'oneTime' })]]],
    ['paying for a switch', [[switching], switched]],
    ['switching one of two plans the car already had', [[switching, held({ planId: 'second', activatedAt: '2026-12-31T00:00:00.000Z' })], switched]],
  ])('allows %s', async (_name, args) => {
    await expect(check(...args)).resolves.toBeUndefined();
  });
});
