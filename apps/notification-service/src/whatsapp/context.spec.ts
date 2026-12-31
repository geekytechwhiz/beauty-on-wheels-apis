import type { NotificationPlan } from '../domain/rules';
import { buildCanonicalContext, formatCivilDate } from './context';

const plan: NotificationPlan = {
  recipient: { kind: 'customer', userId: 'user-1' },
  facts: ['plan-1'],
  target: { routeKey: 'customerUpcomingWashes' },
  variables: { date: { date: '2027-01-08' }, window: 'Morning' },
};

describe('canonical WhatsApp context', () => {
  it('formats a civil date for template parameters', () => {
    expect(formatCivilDate('2027-01-08')).toBe('08 January 2027');
  });

  it('builds wash reminder context from the plan and payload', () => {
    expect(buildCanonicalContext({
      plan,
      recipientName: 'Arun',
      eventTimestamp: '2027-01-07T13:30:00.000Z',
      payload: { visitId: 'visit-1', vehicleNumber: 'KL 07 AB 1234', serviceName: 'Exterior Wash' },
    })).toEqual(expect.objectContaining({
      customerName: 'Arun',
      formattedVisitDate: '08 January 2027',
      visitWindow: 'Morning',
      vehicleNumber: 'KL 07 AB 1234',
      serviceName: 'Exterior Wash',
      visitId: 'visit-1',
    }));
  });

  it('uses the first scheduled wash date from plan activation', () => {
    const context = buildCanonicalContext({
      plan: { ...plan, variables: undefined },
      recipientName: 'Arun',
      eventTimestamp: '2027-01-01T00:00:00.000Z',
      payload: { planId: 'plan-1', firstServiceDate: '2027-01-09', activatedAt: '2027-01-01T00:00:00.000Z' },
    });
    expect(context.formattedVisitDate).toBe('09 January 2027');
    expect(context.confirmationNumber).toBe('plan-1');
  });
});
