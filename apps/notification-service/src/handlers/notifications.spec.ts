import { describeWithDynamo, notificationTable } from '../testing/notification-table.test-helper';

import { randomUUID } from 'crypto';

import { customerScope, managerScope } from '../domain/keys';
import { InboxRepository } from '../repositories/inbox.repository';
import {
  handleGetUnreadCount,
  handleListNotifications,
  handleMarkAllRead,
  handleMarkRead,
  handleRegisterDevice,
  handleRevokeDevice,
} from './notifications';

type Handler = (event: never, context: never) => Promise<unknown>;

const PROJECT = 'project-customer';
const TOKEN = 'ExponentPushToken[abcDEF123]';

async function call(
  handler: unknown,
  options: {
    userId?: string;
    path?: Record<string, string>;
    query?: Record<string, string>;
    body?: unknown;
    authorizer?: Record<string, string>;
  },
) {
  const response = (await (handler as Handler)(
    {
      httpMethod: 'GET',
      headers: { 'Content-Type': 'application/json' },
      pathParameters: options.path ?? null,
      queryStringParameters: options.query ?? null,
      body: options.body === undefined ? null : JSON.stringify(options.body),
      requestContext: {
        requestId: 'request-1',
        authorizer: options.authorizer ?? {
          principalId: 'cognito-sub',
          identityId: 'cognito-sub',
          roles: '["customer"]',
          permissions: '[]',
          ...(options.userId ? { userId: options.userId } : {}),
        },
      },
    } as never,
    { awsRequestId: 'request-1', getRemainingTimeInMillis: () => 10_000 } as never,
  )) as { statusCode: number; body: string };
  return { status: response.statusCode, raw: response.body, body: response.body ? JSON.parse(response.body) : undefined };
}

describeWithDynamo('notification API (DynamoDB Local)', () => {
  const saved = { ...process.env };
  const realFetch = global.fetch;
  const customer = { appId: 'customer' };
  let userId: string;

  const seed = (scope = customerScope(userId), category: 'subscriptions' | 'support' = 'subscriptions') =>
    new InboxRepository().create({
      notificationId: randomUUID(),
      scope,
      businessKey: randomUUID(),
      ruleCode: 'C01',
      category,
      priority: 'high',
      title: 'Your plan is active',
      body: 'Open the app.',
      locale: 'en-IN',
      templateCode: 'planActivated',
      templateVersion: 1,
      target: { routeKey: 'customerPlan', resourceId: 'plan-1' },
      actionRequired: false,
      respectsQuietHours: true,
      pushExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      now: new Date().toISOString(),
    });
  const membership = (data: object, status = 200) => {
    global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({ data }), { status })) as never;
  };
  const registration = {
    appId: 'customer',
    platform: 'android',
    permissionStatus: 'granted',
    expoPushToken: TOKEN,
    expoProjectId: PROJECT,
    appVersion: '1.0.0',
  };

  beforeAll(async () => {
    Object.assign(process.env, {
      EXPO_PROJECT_IDS_CUSTOMER: PROJECT,
      VENDOR_BASE_URL: 'https://vendor.test/dev',
      INTERNAL_SERVICE_TOKEN: 'internal-token',
    });
    await notificationTable.create();
  });
  afterAll(async () => {
    process.env = saved;
    global.fetch = realFetch;
    await notificationTable.drop();
  });
  beforeEach(() => { userId = randomUUID(); });

  describe('identity', () => {
    it('refuses a caller without an application user id', async () => {
      expect((await call(handleListNotifications, { query: customer })).status).toBe(401);
    });

    it('refuses the internal service principal', async () => {
      const authorizer = { principalId: 'internal-service', identityId: 'internal-service', roles: '["INTERNAL"]', permissions: '[]', authKind: 'internal' };
      expect((await call(handleListNotifications, { query: customer, authorizer })).status).toBe(401);
    });

    it('ignores a user id sent by the client', async () => {
      await seed();
      const other = await call(handleListNotifications, { userId: randomUUID(), query: { ...customer, userId } });
      expect(other.body.data.items).toEqual([]);
    });
  });

  describe('inbox', () => {
    it('lists, counts, reads and clears', async () => {
      const { notificationId } = await seed();
      await seed();
      const list = await call(handleListNotifications, { userId, query: customer });
      expect(list.status).toBe(200);
      expect(list.body.data).toMatchObject({ unreadCount: 2, items: [{}, { notificationId, target: { routeKey: 'customerPlan' } }] });
      expect(list.raw).not.toMatch(/"(PK|SK|userId|scopeId|sequence|ttl)"/);

      const read = await call(handleMarkRead, { userId, query: customer, path: { notificationId } });
      expect(read.body.data).toMatchObject({ notificationId, unreadCount: 1 });
      const repeat = await call(handleMarkRead, { userId, query: customer, path: { notificationId } });
      expect(repeat.body.data).toEqual(read.body.data);

      expect((await call(handleMarkAllRead, { userId, query: customer })).body.data.unreadCount).toBe(0);
      expect((await call(handleGetUnreadCount, { userId, query: customer })).body.data.unreadCount).toBe(0);
    });

    it('returns 404 for a notification of another user', async () => {
      const { notificationId } = await seed();
      const response = await call(handleMarkRead, { userId: randomUUID(), query: customer, path: { notificationId } });
      expect(response.status).toBe(404);
    });

    it('pages with a cursor that works only for the same user and filters', async () => {
      await seed();
      await seed();
      const first = await call(handleListNotifications, { userId, query: { ...customer, limit: '1' } });
      const { nextToken } = first.body.data;
      const second = await call(handleListNotifications, { userId, query: { ...customer, limit: '1', nextToken } });
      expect(second.body.data.items).toHaveLength(1);
      expect(second.body.data.nextToken).toBeUndefined();

      const refused = await Promise.all([
        call(handleListNotifications, { userId: randomUUID(), query: { ...customer, nextToken } }),
        call(handleListNotifications, { userId, query: { ...customer, unread: 'true', nextToken } }),
        call(handleListNotifications, { userId, query: { ...customer, nextToken: 'garbage' } }),
      ]);
      expect(refused.map((response) => response.status)).toEqual([400, 400, 400]);
    });

    it('filters by category', async () => {
      await seed();
      await seed(customerScope(userId), 'support');
      const { body } = await call(handleListNotifications, { userId, query: { ...customer, category: 'support' } });
      expect(body.data.items.map((item: { category: string }) => item.category)).toEqual(['support']);
    });

    it.each([
      [{}], [{ appId: 'admin' }], [{ ...customer, limit: '51' }], [{ ...customer, category: 'Support' }], [{ ...customer, unread: 'yes' }],
    ])('rejects the query %j', async (query) => {
      expect((await call(handleListNotifications, { userId, query: query as Record<string, string> })).status).toBe(400);
    });
  });

  describe('partner access', () => {
    const partner = { appId: 'partner' };

    it('opens the inbox of the vendor the user currently belongs to', async () => {
      await seed(managerScope(userId, 'vendor-1'));
      membership({ role: 'owner', vendorId: 'vendor-1', active: true });
      expect((await call(handleGetUnreadCount, { userId, query: partner })).body.data.unreadCount).toBe(1);
      membership({ role: 'owner', vendorId: 'vendor-2', active: true });
      expect((await call(handleGetUnreadCount, { userId, query: partner })).body.data.unreadCount).toBe(0);
      membership({ role: 'staff', vendorId: 'vendor-1', staffId: 'staff-1', active: true });
      expect((await call(handleGetUnreadCount, { userId, query: partner })).body.data.unreadCount).toBe(0);
    });

    it.each([
      [{ role: 'none', active: false }],
      [{ role: 'owner', vendorId: 'vendor-1', active: false }],
      [{ role: 'staff', vendorId: 'vendor-1', active: true }],
    ])('refuses %j', async (access) => {
      membership(access);
      expect((await call(handleGetUnreadCount, { userId, query: partner })).status).toBe(403);
    });

    it('fails closed when membership cannot be checked', async () => {
      membership({}, 500);
      const response = await call(handleGetUnreadCount, { userId, query: partner });
      // The platform error handler reports every 5xx as 500; the code tells a client it can retry.
      expect(response.status).toBe(500);
      expect(response.raw).toContain('DEPENDENCY_UNAVAILABLE');
      expect(response.body.data ?? null).toBeNull();
    });
  });

  describe('devices', () => {
    const installationId = randomUUID();

    it('registers and revokes, and never returns the token', async () => {
      const saved = await call(handleRegisterDevice, { userId, path: { installationId }, body: registration });
      expect(saved.body.data).toEqual({ installationId, appId: 'customer', status: 'active', tokenGeneration: 1 });
      expect(saved.raw).not.toContain('abcDEF123');
      const revoke = () => call(handleRevokeDevice, { userId, path: { installationId }, query: customer });
      expect(await revoke()).toMatchObject({ status: 204, raw: '' });
      expect(await revoke()).toMatchObject({ status: 204, raw: '' });
    });

    it('answers 204 for a device of another user and leaves it registered', async () => {
      const id = randomUUID();
      await call(handleRegisterDevice, { userId, path: { installationId: id }, body: registration });
      const response = await call(handleRevokeDevice, { userId: randomUUID(), path: { installationId: id }, query: customer });
      expect(response.status).toBe(204);
      const again = await call(handleRegisterDevice, { userId, path: { installationId: id }, body: registration });
      expect(again.body.data.tokenGeneration).toBe(1);
    });

    it.each([
      ['another Expo project', { expoProjectId: 'someone-else' }],
      ['a malformed token', { expoPushToken: 'fcm-raw-token' }],
      ['an unknown field', { userId: 'victim' }],
      ['an unknown permission', { permissionStatus: 'Granted' }],
    ])('rejects %s', async (_name, change) => {
      const response = await call(handleRegisterDevice, {
        userId, path: { installationId: randomUUID() }, body: { ...registration, ...change },
      });
      expect(response.status).toBe(400);
    });
  });
});
