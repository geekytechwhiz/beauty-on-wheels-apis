import { describeWithDynamo, notificationTable } from '../testing/notification-table.test-helper';

import { randomUUID } from 'crypto';

import { customerScope, managerScope, type InboxScope } from '../domain/keys';
import type { InstallationRecord } from '../types/records';
import { DispatchRepository } from './dispatch.repository';
import { InboxRepository, type CreateNotificationInput } from './inbox.repository';
import { InstallationsRepository, type RegisterInstallationInput } from './installations.repository';

const NOW = '2026-12-29T09:30:00.000Z';
const LATER = '2026-12-29T09:40:00.000Z';

const inbox = new InboxRepository();
const installations = new InstallationsRepository();
const dispatch = new DispatchRepository();

function notification(scope: InboxScope, overrides: Partial<CreateNotificationInput> = {}): CreateNotificationInput {
  const notificationId = randomUUID();
  return {
    notificationId,
    scope,
    businessKey: notificationId,
    ruleCode: 'C01',
    category: 'subscriptions',
    priority: 'high',
    title: 'Your plan is active',
    body: 'Open the app.',
    locale: 'en-IN',
    templateCode: 'planActivated',
    templateVersion: 1,
    target: { routeKey: 'customerPlan', resourceId: 'plan-1' },
    actionRequired: false,
    respectsQuietHours: true,
    pushExpiresAt: '2026-12-30T09:30:00.000Z',
    now: NOW,
    ...overrides,
  };
}

function device(scope: InboxScope, overrides: Partial<RegisterInstallationInput> = {}): RegisterInstallationInput {
  return {
    scope,
    installationId: randomUUID(),
    platform: 'android',
    permissionStatus: 'granted',
    expoProjectId: 'project-1',
    appVersion: '1.0.0',
    pushToken: `ExponentPushToken[${randomUUID()}]`,
    now: NOW,
    ...overrides,
  };
}

describeWithDynamo('notification repositories (DynamoDB Local)', () => {
  let scope: InboxScope;

  beforeAll(() => notificationTable.create());
  afterAll(() => notificationTable.drop());
  beforeEach(() => { scope = customerScope(randomUUID()); });

  const unread = async () => (await inbox.getMeta(scope))?.unreadCount;
  const listAll = (filter = {}, limit = 50) => inbox.list(scope, filter, { limit, now: NOW });

  describe('inbox', () => {
    it('creates one item when the same fact arrives concurrently', async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, () => inbox.create(notification(scope, { businessKey: `same-${scope.userId}` }))),
      );
      expect(results.filter((result) => result.created)).toHaveLength(1);
      expect(new Set(results.map((result) => result.notificationId)).size).toBe(1);
      expect(await unread()).toBe(1);
      expect((await listAll()).items).toHaveLength(1);
    });

    it('gives concurrent items distinct sequences and an exact count', async () => {
      await Promise.all(Array.from({ length: 5 }, () => inbox.create(notification(scope))));
      const { items } = await listAll();
      expect(items.map((item) => item.sequence)).toEqual([5, 4, 3, 2, 1]);
      expect(await unread()).toBe(5);
    });

    it('decrements once when one item is read concurrently', async () => {
      const { notificationId } = await inbox.create(notification(scope));
      await inbox.create(notification(scope));
      const reads = await Promise.all(
        Array.from({ length: 4 }, () => inbox.markRead(scope, notificationId, LATER)),
      );
      expect(reads.every((read) => read?.readAt === LATER)).toBe(true);
      expect(await unread()).toBe(1);
    });

    it('keeps the count equal to the unread items when creates race read-all', async () => {
      await inbox.create(notification(scope));
      await Promise.all([
        inbox.create(notification(scope)),
        inbox.markAllRead(scope, LATER),
        inbox.create(notification(scope)),
        inbox.markAllRead(scope, LATER),
        inbox.create(notification(scope)),
      ]);
      expect(await unread()).toBe((await listAll({ unread: true })).items.length);
    });

    it('does not decrement for an item already covered by read-all', async () => {
      const { notificationId } = await inbox.create(notification(scope));
      await inbox.markAllRead(scope, LATER);
      await inbox.create(notification(scope));
      expect(await inbox.markRead(scope, notificationId, LATER)).toEqual({ readAt: LATER, unreadCount: 1 });
    });

    it('does not find an item through another inbox', async () => {
      const { notificationId } = await inbox.create(notification(scope));
      expect(await inbox.markRead(customerScope('someone-else'), notificationId, LATER)).toBeNull();
      expect(await inbox.markRead(managerScope(scope.userId, 'v1'), notificationId, LATER)).toBeNull();
      expect(await unread()).toBe(1);
    });

    it('pages through every item once, newest first', async () => {
      for (let index = 0; index < 5; index += 1) await inbox.create(notification(scope));
      const seen: number[] = [];
      let beforeSequence: number | undefined;
      do {
        const page = await inbox.list(scope, {}, { limit: 2, beforeSequence, now: NOW });
        seen.push(...page.items.map((item) => item.sequence));
        beforeSequence = page.nextSequence;
      } while (beforeSequence !== undefined);
      expect(seen).toEqual([5, 4, 3, 2, 1]);
    });

    it('finds a rare category behind many other items', async () => {
      await inbox.create(notification(scope, { category: 'support' }));
      for (let index = 0; index < 60; index += 1) await inbox.create(notification(scope));
      const { items } = await listAll({ category: 'support' }, 5);
      expect(items.map((item) => item.sequence)).toEqual([1]);
    });

    it('hides expired items and corrects the count', async () => {
      await inbox.create(notification(scope, { now: '2026-01-01T00:00:00.000Z' }));
      await inbox.create(notification(scope));
      expect((await listAll()).items).toHaveLength(1);
      expect(await unread()).toBe(2);
      expect((await inbox.reconcileUnread(scope, NOW)).unreadCount).toBe(1);
      expect(await unread()).toBe(1);
    });
  });

  describe('installations', () => {
    it('is idempotent for an unchanged registration', async () => {
      const input = device(scope);
      const first = await installations.register(input);
      const second = await installations.register({ ...input, now: LATER });
      expect([first.tokenGeneration, second.tokenGeneration]).toEqual([1, 1]);
      expect(await installations.listActive(scope)).toHaveLength(1);
    });

    it('moves a shared phone to the new user', async () => {
      const input = device(scope);
      await installations.register(input);
      const other = customerScope(randomUUID());
      const moved = await installations.register({ ...input, scope: other });
      expect(moved.tokenGeneration).toBe(2);
      expect(await installations.listActive(scope)).toHaveLength(0);
      expect(await installations.listActive(other)).toHaveLength(1);
    });

    it('takes a token away from the installation that held it', async () => {
      const first = device(scope);
      await installations.register(first);
      const other = customerScope(randomUUID());
      await installations.register(device(other, { pushToken: first.pushToken }));
      expect(await installations.listActive(scope)).toHaveLength(0);
      const previous = await installations.find('customer', first.installationId);
      expect(previous).toMatchObject({ status: 'inboxOnly' });
      expect(previous?.pushToken).toBeUndefined();
    });

    it('leaves one active owner when a token is registered concurrently', async () => {
      const pushToken = `ExponentPushToken[${randomUUID()}]`;
      const scopes = [scope, customerScope(randomUUID()), customerScope(randomUUID())];
      await Promise.all(scopes.map((each) => installations.register(device(each, { pushToken }))));
      const active = (await Promise.all(scopes.map((each) => installations.listActive(each)))).flat();
      expect(active).toHaveLength(1);
    });

    it('registers without a token when permission is denied', async () => {
      const saved = await installations.register(device(scope, { permissionStatus: 'denied' }));
      expect(saved).toMatchObject({ status: 'inboxOnly' });
      expect(saved.pushToken).toBeUndefined();
      expect(await installations.listActive(scope)).toHaveLength(0);
    });

    it('revokes once, only for the owner, and frees the token', async () => {
      const input = device(scope);
      await installations.register(input);
      expect(await installations.revoke('customer', input.installationId, 'intruder', LATER)).toBe(false);
      expect(await installations.revoke('customer', input.installationId, scope.userId, LATER)).toBe(true);
      expect(await installations.revoke('customer', input.installationId, scope.userId, LATER)).toBe(false);
      expect(await installations.listActive(scope)).toHaveLength(0);
      expect(await installations.register(input)).toMatchObject({ status: 'active', tokenGeneration: 2 });
    });

    it('ignores a dead-token report for an earlier generation', async () => {
      const input = device(scope);
      await installations.register(input);
      await installations.register({ ...input, pushToken: `ExponentPushToken[${randomUUID()}]` });
      expect(await installations.disableToken('customer', input.installationId, 1)).toBe(false);
      expect(await installations.listActive(scope)).toHaveLength(1);
      expect(await installations.disableToken('customer', input.installationId, 2)).toBe(true);
      expect(await installations.listActive(scope)).toHaveLength(0);
    });

    it('never stores the raw token in a key', async () => {
      const input = device(scope);
      await installations.register(input);
      const keys = (await notificationTable.rows()).flatMap((row) => [row.PK, row.SK, row.GSI1PK, row.GSI1SK]);
      expect(keys.join('|')).not.toContain(input.pushToken);
    });
  });

  describe('dispatch', () => {
    let notificationId: string;
    let installation: InstallationRecord;

    beforeEach(async () => {
      ({ notificationId } = await inbox.create(notification(scope)));
      installation = await installations.register(device(scope));
    });

    const dueIds = async (now: string) =>
      (await Promise.all([0, 1, 2, 3].map((shard) => dispatch.dueOutbox(shard, now, 100))))
        .flat()
        .map((row) => row.notificationId);

    it('is due until queued, and again once rescheduled', async () => {
      expect(await dueIds(NOW)).toContain(notificationId);
      expect(await dispatch.markQueued(notificationId, NOW)).toBe(true);
      expect(await dispatch.markQueued(notificationId, NOW)).toBe(false);
      expect(await dueIds(NOW)).not.toContain(notificationId);
      await dispatch.reschedule(notificationId, LATER, NOW);
      expect(await dueIds(NOW)).not.toContain(notificationId);
      expect(await dueIds(LATER)).toContain(notificationId);
    });

    it('cannot be rescheduled after completion', async () => {
      await dispatch.complete(notificationId, 'attempted', NOW);
      expect(await dispatch.reschedule(notificationId, LATER, NOW)).toBe(false);
    });

    it('lets one worker claim a device', async () => {
      const claims = await Promise.all(
        Array.from({ length: 4 }, () => dispatch.claimDelivery(notificationId, installation, NOW)),
      );
      expect(claims.map((claim) => claim.state).sort()).toEqual(['claimed', 'inFlight', 'inFlight', 'inFlight']);
    });

    it('marks a lapsed send ambiguous and never sends it again', async () => {
      await dispatch.claimDelivery(notificationId, installation, NOW);
      expect(await dispatch.claimDelivery(notificationId, installation, LATER)).toEqual({ state: 'done' });
      expect(await dispatch.claimDelivery(notificationId, installation, LATER)).toEqual({ state: 'done' });
      const [row] = (await notificationTable.rows('NotificationDelivery')).filter((r) => r.notificationId === notificationId);
      expect(row).toMatchObject({ status: 'ambiguous', errorCode: 'leaseExpired', attemptCount: 1 });
    });

    it('allows a retry only after a known failure', async () => {
      const first = await dispatch.claimDelivery(notificationId, installation, NOW);
      if (first.state !== 'claimed') throw new Error('expected a claim');
      await dispatch.finishDelivery(first.record, 'pending', NOW, { errorCode: 'rateLimited' });
      expect(await dispatch.claimDelivery(notificationId, installation, NOW)).toMatchObject({
        state: 'claimed',
        record: { attemptCount: 2 },
      });
    });

    it('indexes an accepted ticket until its receipt is final', async () => {
      const claim = await dispatch.claimDelivery(notificationId, installation, NOW);
      if (claim.state !== 'claimed') throw new Error('expected a claim');
      await dispatch.acceptDelivery(claim.record, 'ticket-1', LATER, NOW);
      const find = async (now: string) =>
        (await Promise.all([0, 1, 2, 3].map((shard) => dispatch.dueReceipts(shard, now, 100))))
          .flat()
          .find((row) => row.notificationId === notificationId);
      expect(await find(NOW)).toBeUndefined();
      const waiting = await find(LATER);
      expect(waiting).toMatchObject({ status: 'providerAccepted', ticketId: 'ticket-1' });
      if (waiting) await dispatch.finishDelivery(waiting, 'handedOff', LATER);
      expect(await find(LATER)).toBeUndefined();
    });
  });
});
