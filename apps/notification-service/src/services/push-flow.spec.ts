import { describeWithDynamo, notificationTable, type Row } from '../testing/notification-table.test-helper';

import { randomUUID } from 'crypto';

import { customerScope, type InboxScope } from '../domain/keys';
import { DependencyUnavailableError } from '../integrations/internal-http.client';
import type { PushMessage, PushProvider, PushReceipt, SendResult } from '../providers/push-provider';
import { DispatchRepository } from '../repositories/dispatch.repository';
import { InboxRepository } from '../repositories/inbox.repository';
import { InstallationsRepository } from '../repositories/installations.repository';
import { DeliveryInFlightError, DeliveryService } from './delivery.service';
import { IngestService } from './ingest.service';
import { ReceiptsService } from './receipts.service';
import { RelayService } from './relay.service';

const START = '2026-12-29T09:30:00.000Z'; // 15:00 in Kochi
const HOUR = 60 * 60 * 1000;

const inbox = new InboxRepository();
const installations = new InstallationsRepository();
const dispatch = new DispatchRepository();

describeWithDynamo('event to push (DynamoDB Local)', () => {
  const saved = { ...process.env };
  let now: Date;
  let scope: InboxScope;
  let planId: string;
  let sent: PushMessage[];
  let respond: (message: PushMessage) => SendResult | Error;
  let receipts: Map<string, PushReceipt>;
  let queued: string[];
  let preferences: { get: jest.Mock };
  let scopes: { resolve: jest.Mock };

  const clock = () => now;
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  const provider: PushProvider = {
    async sendBatch(_appId, messages) {
      sent.push(...messages);
      return messages.map((message) => {
        const result = respond(message);
        if (result instanceof Error) throw result;
        return result;
      });
    },
    async getReceipts(_appId, ids) {
      return new Map([...receipts].filter(([id]) => ids.includes(id)));
    },
  };
  const relay = () =>
    new RelayService(dispatch, { enqueue: async (ids) => { queued.push(...ids); return ids; } }, clock);
  const ingest = async (overrides = {}) => {
    const [result] = await new IngestService(inbox, relay(), clock).ingest({
      eventId: randomUUID(),
      eventType: 'CustomerPlan.Activated',
      timestamp: START,
      payload: { planId, customerId: scope.userId, vendorId: 'vendor-secret', activatedAt: START },
      ...overrides,
    });
    return result;
  };
  const delivery = () => new DeliveryService(dispatch, installations, scopes, preferences, provider, clock);
  const poll = () => new ReceiptsService(dispatch, installations, provider, clock).pollDue();
  const addDevice = (installationId: string = randomUUID()) =>
    installations.register({
      scope,
      installationId,
      platform: 'android',
      permissionStatus: 'granted',
      expoProjectId: 'project-1',
      appVersion: '1.0.0',
      pushToken: `ExponentPushToken[${randomUUID()}]`,
      now: START,
    });
  const create = async () => {
    const result = await ingest();
    if (result.decision !== 'created') throw new Error(`expected created, got ${JSON.stringify(result)}`);
    return result.notificationId;
  };
  const deliveries = async (notificationId: string): Promise<Row[]> =>
    (await notificationTable.rows('NotificationDelivery')).filter((row) => row.notificationId === notificationId);

  beforeAll(() => notificationTable.create());
  afterAll(async () => { process.env = saved; await notificationTable.drop(); });
  beforeEach(() => {
    Object.assign(process.env, {
      NOTIFICATIONS_INGEST_ENABLED: 'true',
      NOTIFICATIONS_PUSH_ENABLED: 'true',
      NOTIFICATIONS_SCHEDULER_ENABLED: 'true',
      NOTIFICATIONS_SHADOW_MODE: 'false',
      NOTIFICATIONS_ENABLED_RULES: 'C01,C12',
    });
    now = new Date(START);
    scope = customerScope(randomUUID());
    planId = randomUUID();
    sent = [];
    queued = [];
    receipts = new Map();
    respond = () => ({ outcome: 'accepted', ticketId: `ticket-${randomUUID()}` });
    preferences = { get: jest.fn().mockResolvedValue({ push: true }) };
    scopes = { resolve: jest.fn().mockImplementation(async (userId: string) => customerScope(userId)) };
  });

  describe('ingest', () => {
    it('creates one notification for a redelivered event and queues it once', async () => {
      const notificationId = await create();
      expect(await ingest()).toEqual({ decision: 'duplicate', notificationId });
      expect(queued).toEqual([notificationId]);
      expect((await inbox.getMeta(scope))?.unreadCount).toBe(1);
    });

    it.each([
      ['the rule is not listed', { NOTIFICATIONS_ENABLED_RULES: '' }, 'ruleDisabled'],
      ['ingest is off', { NOTIFICATIONS_INGEST_ENABLED: 'false' }, 'ingestDisabled'],
      ['shadow mode is on', { NOTIFICATIONS_SHADOW_MODE: 'true' }, 'shadow'],
    ])('writes nothing when %s', async (_name, environment, reason) => {
      Object.assign(process.env, environment);
      expect(await ingest()).toEqual({ decision: 'suppressed', reason });
      expect(await inbox.getMeta(scope)).toBeNull();
    });

    it('keeps the item when queuing fails, and the tick recovers it', async () => {
      const broken = new RelayService(dispatch, { enqueue: async () => { throw new Error('sqs down'); } }, clock);
      const [result] = await new IngestService(inbox, broken, clock).ingest({
        eventId: 'e', eventType: 'CustomerPlan.Activated', timestamp: START, payload: { planId, customerId: scope.userId, activatedAt: START },
      });
      expect(result.decision).toBe('created');
      await relay().relayDue();
      expect(queued).toContain((result as { notificationId: string }).notificationId);
    });
  });

  describe('delivery', () => {
    it('sends to each device once, with ids and generic text only', async () => {
      await addDevice();
      await addDevice();
      const notificationId = await create();
      expect(await delivery().deliver(notificationId)).toBe('attempted');
      expect(await delivery().deliver(notificationId)).toBe('alreadyCompleted');
      expect(sent).toHaveLength(2);
      expect(sent[0].data).toEqual({ schemaVersion: 1, notificationId, routeKey: 'customerPlan', resourceId: planId });
      expect(JSON.stringify(sent)).not.toContain('vendor-secret');
      expect((await deliveries(notificationId)).map((row) => row.status)).toEqual(['providerAccepted', 'providerAccepted']);
    });

    it.each([
      ['push is switched off', () => { process.env.NOTIFICATIONS_PUSH_ENABLED = 'false'; }, 'pushDisabled'],
      ['the user turned push off', () => { preferences.get.mockResolvedValue({ push: false }); }, 'preferenceOff'],
      ['the user lost access', () => { scopes.resolve.mockResolvedValue(null); }, 'scopeRevoked'],
      ['the push is too old', () => { advance(25 * HOUR); }, 'expired'],
    ])('does not send when %s, and keeps the inbox item', async (_name, arrange, outcome) => {
      await addDevice();
      const notificationId = await create();
      arrange();
      expect(await delivery().deliver(notificationId)).toBe(outcome);
      expect(sent).toHaveLength(0);
      expect((await inbox.getMeta(scope))?.unreadCount).toBe(1);
    });

    it('closes when there is no device', async () => {
      expect(await delivery().deliver(await create())).toBe('noActiveDevice');
    });

    it('does not send to a device that signed out after the event', async () => {
      const device = await addDevice();
      const notificationId = await create();
      await installations.revoke('customer', device.installationId, scope.userId, START);
      expect(await delivery().deliver(notificationId)).toBe('noActiveDevice');
      expect(sent).toHaveLength(0);
    });

    it('waits, without sending, when preferences cannot be read', async () => {
      await addDevice();
      const notificationId = await create();
      preferences.get.mockRejectedValueOnce(new DependencyUnavailableError('User preferences'));
      await expect(delivery().deliver(notificationId)).rejects.toBeInstanceOf(DependencyUnavailableError);
      expect(sent).toHaveLength(0);
      expect(await delivery().deliver(notificationId)).toBe('attempted');
    });

    it('holds a night-time push until quiet hours end', async () => {
      await addDevice();
      const notificationId = await create();
      now = new Date('2026-12-29T18:00:00.000Z'); // 23:30 in Kochi
      expect(await delivery().deliver(notificationId)).toBe('rescheduled');
      expect(sent).toHaveLength(0);
      expect((await dispatch.getOutbox(notificationId))?.dueAt).toBe('2026-12-30T01:30:00.000Z');
      now = new Date('2026-12-30T01:30:00.000Z');
      expect(await delivery().deliver(notificationId)).toBe('attempted');
      expect(sent).toHaveLength(1);
    });

    it('retries only the device that failed', async () => {
      const failing = await addDevice();
      await addDevice();
      const notificationId = await create();
      respond = (message) =>
        message.pushToken === failing.pushToken && sent.length <= 2
          ? { outcome: 'retryable', errorCode: 'rateLimited' }
          : { outcome: 'accepted', ticketId: `ticket-${randomUUID()}` };
      expect(await delivery().deliver(notificationId)).toBe('rescheduled');
      advance(HOUR);
      expect(await delivery().deliver(notificationId)).toBe('attempted');
      expect(sent.filter((message) => message.pushToken === failing.pushToken)).toHaveLength(2);
      expect(sent).toHaveLength(3);
    });

    it('gives up after a bounded number of attempts', async () => {
      await addDevice();
      const notificationId = await create();
      respond = () => ({ outcome: 'retryable', errorCode: 'serverError' });
      const outcomes: string[] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        outcomes.push(await delivery().deliver(notificationId));
        advance(HOUR / 2);
      }
      expect(outcomes[5]).toBe('attempted');
      expect(sent).toHaveLength(6);
      expect((await deliveries(notificationId))[0]).toMatchObject({ status: 'failed', attemptCount: 6 });
    });

    it('never repeats a send whose outcome is unknown', async () => {
      await addDevice();
      const notificationId = await create();
      respond = () => new Error('timeout');
      expect(await delivery().deliver(notificationId)).toBe('attempted');
      expect(await delivery().deliver(notificationId)).toBe('alreadyCompleted');
      expect(sent).toHaveLength(1);
      expect((await deliveries(notificationId))[0]).toMatchObject({ status: 'ambiguous' });
    });

    it('disables a device the provider rejects', async () => {
      await addDevice();
      respond = () => ({ outcome: 'invalidDevice', errorCode: 'DeviceNotRegistered' });
      await delivery().deliver(await create());
      expect(await installations.listActive(scope)).toHaveLength(0);
    });

    it('keeps the push open while another worker is sending', async () => {
      const device = await addDevice();
      const notificationId = await create();
      await dispatch.claimDelivery(notificationId, device, now.toISOString());
      await expect(delivery().deliver(notificationId)).rejects.toBeInstanceOf(DeliveryInFlightError);
      expect((await dispatch.getOutbox(notificationId))?.status).not.toBe('completed');
    });

    it('redelivers only the failed messages of a batch', async () => {
      await addDevice();
      const notificationId = await create();
      const failed = await delivery().deliverBatch([
        { messageId: 'bad-json', body: '{' },
        { messageId: 'good', body: JSON.stringify({ notificationId }) },
      ]);
      expect(failed).toEqual(['bad-json']);
      expect(sent).toHaveLength(1);
    });
  });

  describe('receipts', () => {
    const accepted = async () => {
      const device = await addDevice();
      const notificationId = await create();
      await delivery().deliver(notificationId);
      const [row] = await deliveries(notificationId);
      return { device, notificationId, ticketId: String(row.ticketId) };
    };
    const statusOf = async (notificationId: string) => (await deliveries(notificationId))[0].status;

    it('records a handoff after the receipt delay', async () => {
      const { notificationId, ticketId } = await accepted();
      receipts.set(ticketId, { outcome: 'handedOff' });
      await poll();
      expect(await statusOf(notificationId)).toBe('providerAccepted');
      advance(HOUR / 4);
      await poll();
      expect(await statusOf(notificationId)).toBe('handedOff');
    });

    it('keeps waiting for a missing receipt, then records unknown', async () => {
      const { notificationId } = await accepted();
      advance(HOUR);
      await poll();
      expect(await statusOf(notificationId)).toBe('providerAccepted');
      advance(23 * HOUR);
      await poll();
      expect(await statusOf(notificationId)).toBe('unknown');
    });

    it('does not remove a token registered after the failed push', async () => {
      const { device, notificationId, ticketId } = await accepted();
      await addDevice(device.installationId);
      receipts.set(ticketId, { outcome: 'invalidDevice', errorCode: 'DeviceNotRegistered' });
      advance(HOUR);
      await poll();
      expect(await statusOf(notificationId)).toBe('failed');
      expect(await installations.listActive(scope)).toHaveLength(1);
    });
  });
});
