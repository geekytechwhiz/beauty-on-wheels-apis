import { ConditionalWriteConflictError } from '@api-hub/utils';

import type { SwitchNotice } from '../repositories/customer-plans.repository';
import type { CustomerPlanRecord, PlanSwitchView } from '../types/customer-plan.types';
import { PlanSwitchNoticeService, PlanSwitchService } from './plan-switch.service';

const requestedAt = '2027-01-05T06:00:00.000Z';
const notice: SwitchNotice = { planId: 'old', requestedAt, nextActionAt: requestedAt };
const plan = (extra: Partial<CustomerPlanRecord> = {}) => ({
  planId: 'old', customerId: 'customer-1', visitWindow: { timezone: 'Asia/Kolkata' }, pendingSwitch: { offeringId: 'premium', requestedAt }, ...extra,
}) as CustomerPlanRecord;

function setup(stored: CustomerPlanRecord | null, view?: Partial<PlanSwitchView>) {
  const plans = {
    getPlan: jest.fn().mockResolvedValue(stored),
    listDueSwitchNotices: jest.fn().mockResolvedValue([notice]),
    deferSwitchNotice: jest.fn().mockResolvedValue(undefined),
    closeSwitchNotice: jest.fn().mockResolvedValue(undefined),
  };
  const run = () => new PlanSwitchNoticeService(plans, { view: async () => view as PlanSwitchView }, () => new Date('2027-01-25T06:00:00.000Z')).runDue();
  return { plans, run };
}

describe('telling a customer that the new plan can be paid', () => {
  it('publishes once, for the request it belongs to', async () => {
    const { plans, run } = setup(plan(), { status: 'paymentDue', startsOn: '2027-01-28' });
    await expect(run()).resolves.toEqual({ processed: 1, failed: 0 });
    expect(plans.closeSwitchNotice).toHaveBeenCalledWith(notice, expect.objectContaining({
      change: 'switchPaymentDue',
      eventId: `CustomerPlan.SwitchPaymentDue:old:${requestedAt}`,
      payload: { planId: 'old', customerId: 'customer-1', requestedAt, startsOn: '2027-01-28', occurredAt: '2027-01-25T06:00:00.000Z' },
    }));
  });

  it('waits for the first day it can be paid', async () => {
    const { plans, run } = setup(plan(), { status: 'scheduled', payFrom: '2027-02-01' });
    await run();
    expect(plans.deferSwitchNotice).toHaveBeenCalledWith({ ...notice, nextActionAt: '2027-01-31T18:30:00.000Z' });
    expect(plans.closeSwitchNotice).not.toHaveBeenCalled();
  });

  it.each([
    ['undone', plan({ pendingSwitch: undefined }), { status: 'paymentDue' }],
    ['replaced by another request', plan({ pendingSwitch: { offeringId: 'gold', requestedAt: '2027-01-06T00:00:00.000Z' } as never }), { status: 'paymentDue' }],
    ['already paid', plan(), { status: 'paid' }],
    ['cancelled', plan(), undefined],
    ['gone', null, undefined],
  ])('ends silently when the switch is %s', async (_case, stored, view) => {
    const { plans, run } = setup(stored, view as Partial<PlanSwitchView> | undefined);
    await run();
    expect(plans.closeSwitchNotice).toHaveBeenCalledWith(notice);
  });

  it('leaves a notice another run finished, and retries a failure later', async () => {
    const raced = setup(plan(), { status: 'paymentDue', startsOn: '2027-01-28' });
    raced.plans.closeSwitchNotice.mockRejectedValue(new ConditionalWriteConflictError('gone'));
    await expect(raced.run()).resolves.toEqual({ processed: 1, failed: 0 });
    expect(raced.plans.deferSwitchNotice).not.toHaveBeenCalled();

    const broken = setup(plan(), { status: 'paymentDue', startsOn: '2027-01-28' });
    broken.plans.closeSwitchNotice.mockRejectedValue(new Error('throttled'));
    await expect(broken.run()).resolves.toEqual({ processed: 1, failed: 1 });
    expect(broken.plans.deferSwitchNotice).toHaveBeenCalledWith({ ...notice, nextActionAt: '2027-01-25T06:15:00.000Z' });
  });
});

describe('asking to switch', () => {
  afterEach(() => { delete process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED; });

  it.each([['true', 1], ['false', 0]])('with events %s stores %i notice together with the request', async (enabled, count) => {
    process.env.BOOKING_LIFECYCLE_EVENTS_ENABLED = enabled;
    const savePlan = jest.fn();
    savePlan.mockImplementation(async (next: CustomerPlanRecord) => next);
    const stored = plan({ pendingSwitch: undefined, paymentStatus: 'PAID', activatedAt: '2026-12-28T05:00:00.000Z', createdAt: '2026-12-28T05:00:00.000Z', billingPeriod: 'monthly', entitlements: [], version: 1 });
    const service = new PlanSwitchService({ savePlan, listVisits: async () => [], listCustomerPlans: async () => [], listPayments: async () => [], getPlan: async () => null }, undefined, () => new Date(requestedAt));
    const saved = await service.request(stored, { offeringId: 'premium' } as never);
    expect(saved.pendingSwitch?.requestedAt).toBe(requestedAt);
    const notices = savePlan.mock.calls[0].slice(2);
    expect(notices).toHaveLength(count);
    if (count) expect(notices[0]).toMatchObject({ ...notice, SK: `SWITCH_NOTICE#${requestedAt}`, GSI2PK: 'SWITCH_NOTICE_DUE' });
  });
});
