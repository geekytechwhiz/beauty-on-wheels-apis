import { flags } from '../configs/env.config';
import type { NotificationPlan, NotificationRule } from '../domain/rules';
import { customerScope } from '../domain/keys';
import { WhatsAppDispatchService } from './dispatch.service';

const rule = {
  ruleCode: 'C02',
  category: 'washes',
  priority: 'normal',
  templateCode: 'scheduleConfirmed',
  actionRequired: false,
  pushTtlSeconds: 60,
  respectsQuietHours: false,
} as NotificationRule;

const plan: NotificationPlan = {
  recipient: { kind: 'customer', userId: 'user-1' },
  facts: ['plan-1'],
  target: { routeKey: 'customerUpcomingWashes' },
};

describe('WhatsAppDispatchService', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
  });

  it('does not send when WhatsApp is disabled', async () => {
    process.env.NOTIFICATIONS_WHATSAPP_ENABLED = 'false';
    const channel = { send: jest.fn() };
    const service = new WhatsAppDispatchService({ get: jest.fn() }, { get: jest.fn() }, channel);
    await expect(service.dispatch({
      rule, plan, scope: customerScope('user-1'), businessKey: 'k', timestamp: '2027-01-01T00:00:00.000Z',
    })).resolves.toBe('skipped');
    expect(channel.send).not.toHaveBeenCalled();
  });

  it('suppresses WhatsApp until the user has saved preferences', async () => {
    process.env.NOTIFICATIONS_WHATSAPP_ENABLED = 'true';
    process.env.NOTIFICATIONS_WHATSAPP_AUDIENCE = 'all';
    const channel = { send: jest.fn() };
    const service = new WhatsAppDispatchService(
      { get: jest.fn().mockResolvedValue({ push: true, whatsapp: true }) },
      { get: jest.fn() },
      channel,
    );
    await expect(service.dispatch({
      rule, plan, scope: customerScope('user-1'), businessKey: 'k', timestamp: '2027-01-01T00:00:00.000Z',
    })).resolves.toBe('skipped');
    expect(channel.send).not.toHaveBeenCalled();
    expect(flags.whatsappEnabled).toBe(true);
  });

  it('sends a mapped notification with canonical context and an idempotency key', async () => {
    process.env.NOTIFICATIONS_WHATSAPP_ENABLED = 'true';
    process.env.NOTIFICATIONS_WHATSAPP_AUDIENCE = 'user-1';
    const channel = { send: jest.fn().mockResolvedValue({ messageId: 'wamid.1', status: 'submitted' }) };
    const service = new WhatsAppDispatchService(
      { get: jest.fn().mockResolvedValue({ push: true, whatsapp: true, updatedAt: '2027-01-01T00:00:00.000Z' }) },
      { get: jest.fn().mockResolvedValue({ id: 'user-1', firstName: 'Arun', phone: '+9198', status: 'active' }) },
      channel,
    );
    await expect(service.dispatch({
      rule,
      plan,
      scope: customerScope('user-1'),
      businessKey: 'biz',
      timestamp: '2027-01-01T00:00:00.000Z',
      payload: { planId: 'plan-1', activatedAt: '2027-01-01T00:00:00.000Z' },
    })).resolves.toBe('sent');
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
      notificationType: 'WASH_SCHEDULE_CONFIRMED',
      idempotencyKey: 'whatsapp:biz',
      context: expect.objectContaining({ customerName: 'Arun', confirmationNumber: 'plan-1' }),
    }));
  });

  it('retries a transient channel failure and then succeeds', async () => {
    process.env.NOTIFICATIONS_WHATSAPP_ENABLED = 'true';
    process.env.NOTIFICATIONS_WHATSAPP_AUDIENCE = 'all';
    const channel = {
      send: jest.fn()
        .mockRejectedValueOnce(Object.assign(new Error('unavailable'), { retryable: true }))
        .mockResolvedValueOnce({ messageId: 'wamid.2', status: 'submitted' }),
    };
    const service = new WhatsAppDispatchService(
      { get: jest.fn().mockResolvedValue({ push: true, whatsapp: true, updatedAt: '2027-01-01T00:00:00.000Z' }) },
      { get: jest.fn().mockResolvedValue({ id: 'user-1', firstName: 'Arun', phone: '+9198', status: 'active' }) },
      channel,
    );
    await expect(service.dispatch({
      rule, plan, scope: customerScope('user-1'), businessKey: 'biz', timestamp: '2027-01-01T00:00:00.000Z',
    })).resolves.toBe('sent');
    expect(channel.send).toHaveBeenCalledTimes(2);
  });

  it('overrides recipient and template in integration test mode without changing the business idempotency key', async () => {
    process.env.NOTIFICATIONS_WHATSAPP_ENABLED = 'true';
    process.env.NOTIFICATIONS_WHATSAPP_AUDIENCE = 'all';
    process.env.NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE = 'true';
    process.env.NOTIFICATIONS_WHATSAPP_TEST_RECIPIENT = '919037243199';
    process.env.STAGE = 'dev';
    const channel = { send: jest.fn().mockResolvedValue({ messageId: 'wamid.test', status: 'submitted' }) };
    const service = new WhatsAppDispatchService(
      { get: jest.fn().mockResolvedValue({ push: true, whatsapp: true, updatedAt: '2027-01-01T00:00:00.000Z' }) },
      { get: jest.fn().mockResolvedValue({ id: 'user-1', firstName: 'Customer', phone: '+919811111111', status: 'active' }) },
      channel,
    );
    const completed = { ...rule, ruleCode: 'C05' };
    await expect(service.dispatch({
      rule: completed,
      plan: { ...plan, facts: ['visit-123'], target: { routeKey: 'customerVisit', resourceId: 'visit-123' } },
      scope: customerScope('user-1'),
      businessKey: 'c05-visit-123',
      timestamp: '2027-01-01T00:00:00.000Z',
      correlationId: 'corr-9',
      eventName: 'PackageVisit.Completed',
    })).resolves.toBe('sent');
    expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
      to: '919037243199',
      notificationType: 'WASH_COMPLETED',
      idempotencyKey: 'whatsapp:c05-visit-123',
      integrationTestBody: expect.objectContaining({
        to: '919037243199',
        originalNotificationType: 'WASH_COMPLETED',
        originalTemplateName: 'carish_wash_completed',
        integrationTestMode: true,
        businessEntityId: 'visit-123',
        template: expect.objectContaining({ name: 'appointment_confirmed' }),
      }),
    }));
  });

  it('does not send dummy content when the test recipient is missing', async () => {
    process.env.NOTIFICATIONS_WHATSAPP_ENABLED = 'true';
    process.env.NOTIFICATIONS_WHATSAPP_AUDIENCE = 'all';
    process.env.NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE = 'true';
    process.env.STAGE = 'dev';
    delete process.env.NOTIFICATIONS_WHATSAPP_TEST_RECIPIENT;
    delete process.env.WHATSAPP_TEST_RECIPIENT;
    const channel = { send: jest.fn() };
    const service = new WhatsAppDispatchService(
      { get: jest.fn() },
      { get: jest.fn() },
      channel,
    );
    await expect(service.dispatch({
      rule, plan, scope: customerScope('user-1'), businessKey: 'k', timestamp: '2027-01-01T00:00:00.000Z',
    })).resolves.toBe('skipped');
    expect(channel.send).not.toHaveBeenCalled();
  });

  it('does not retry a permanent channel rejection', async () => {
    process.env.NOTIFICATIONS_WHATSAPP_ENABLED = 'true';
    process.env.NOTIFICATIONS_WHATSAPP_AUDIENCE = 'all';
    const channel = { send: jest.fn().mockRejectedValue(Object.assign(new Error('rejected'), { retryable: false })) };
    const service = new WhatsAppDispatchService(
      { get: jest.fn().mockResolvedValue({ push: true, whatsapp: true, updatedAt: '2027-01-01T00:00:00.000Z' }) },
      { get: jest.fn().mockResolvedValue({ id: 'user-1', firstName: 'Arun', phone: '+9198', status: 'active' }) },
      channel,
    );
    await expect(service.dispatch({
      rule, plan, scope: customerScope('user-1'), businessKey: 'biz', timestamp: '2027-01-01T00:00:00.000Z',
    })).resolves.toBe('failed');
    expect(channel.send).toHaveBeenCalledTimes(1);
  });
});
