import { flags } from '../configs/env.config';
import { ExpoPushProvider } from './expo-push.provider';
import type { PushMessage } from './push-provider';

const message = (id: string): PushMessage => ({
  pushToken: `ExponentPushToken[${id}]`, title: 'T', body: 'B', ttlSeconds: 60, priority: 'high',
  data: { schemaVersion: 1, notificationId: id, routeKey: 'customerPlan' },
});
const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;
const fetcher = jest.fn();
const provider = new ExpoPushProvider(fetcher);
const saved = { ...process.env };

beforeEach(() => jest.resetAllMocks());
afterEach(() => { process.env = { ...saved }; });

describe('Expo push provider', () => {
  it('sends in groups of 100 and keeps the order of results', async () => {
    process.env.EXPO_ACCESS_TOKEN_PARTNER = 'secret';
    fetcher.mockImplementation(async (_url: string, init: RequestInit) =>
      answer(200, { data: (JSON.parse(init.body as string) as Array<{ data: { notificationId: string } }>).map(({ data }) => ({ status: 'ok', id: `t-${data.notificationId}` })) }));
    const results = await provider.sendBatch('partner', Array.from({ length: 150 }, (_, index) => message(String(index))));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][1].headers.authorization).toBe('Bearer secret');
    expect(results[149]).toEqual({ outcome: 'accepted', ticketId: 't-149' });
  });

  it.each([
    ['DeviceNotRegistered', 'invalidDevice'],
    ['MessageRateExceeded', 'retryable'],
    ['InvalidCredentials', 'misconfigured'],
    ['MessageTooBig', 'permanent'],
  ])('maps a ticket error %s to %s', async (error, outcome) => {
    fetcher.mockResolvedValue(answer(200, { data: [{ status: 'error', message: '"ExponentPushToken[a]" failed', details: { error } }] }));
    expect(await provider.sendBatch('customer', [message('a')])).toEqual([{ outcome, errorCode: error }]);
  });

  it.each([
    ['a rate limit', answer(429, { errors: [{ code: 'TOO_MANY_REQUESTS' }] }), 'retryable'],
    ['an outage', answer(503, undefined), 'retryable'],
    ['a missing access token', answer(400, { errors: [{ code: 'UNAUTHORIZED' }] }), 'misconfigured'],
    ['a rejected request', answer(400, { errors: [{ code: 'VALIDATION_ERROR' }] }), 'permanent'],
    ['an unreadable success', answer(200, { data: [] }), 'ambiguous'],
  ])('handles %s', async (_name, response, outcome) => {
    fetcher.mockResolvedValue(response);
    expect((await provider.sendBatch('customer', [message('a')]))[0].outcome).toBe(outcome);
  });

  it('does not claim a send failed when no answer came', async () => {
    fetcher.mockRejectedValue(new Error('socket closed'));
    expect((await provider.sendBatch('customer', [message('a')]))[0].outcome).toBe('ambiguous');
  });

  it('reads receipts and leaves out the ones that are not ready', async () => {
    fetcher.mockResolvedValue(answer(200, { data: { a: { status: 'ok' }, b: { status: 'error', message: 'x', details: { error: 'DeviceNotRegistered' } } } }));
    expect(await provider.getReceipts('customer', ['a', 'b', 'c'])).toEqual(new Map([
      ['a', { outcome: 'handedOff' }],
      ['b', { outcome: 'invalidDevice', errorCode: 'DeviceNotRegistered' }],
    ]));
  });
});

describe('live push audience', () => {
  it('reaches nobody until someone is named', () => {
    process.env.PUSH_PROVIDER = 'expo';
    process.env.NOTIFICATIONS_PUSH_AUDIENCE = '';
    expect(flags.isInPushAudience('user-1')).toBe(false);
    process.env.NOTIFICATIONS_PUSH_AUDIENCE = 'user-1,user-2';
    expect([flags.isInPushAudience('user-1'), flags.isInPushAudience('user-3')]).toEqual([true, false]);
    process.env.NOTIFICATIONS_PUSH_AUDIENCE = 'all';
    expect(flags.isInPushAudience('user-3')).toBe(true);
  });
});
