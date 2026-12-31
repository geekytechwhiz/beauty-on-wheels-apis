import { handleInternalClockRules, handleInternalNotificationEvent } from './internal';

describe('internal notification test hooks', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
  });

  it('rejects production callers', async () => {
    process.env.STAGE = 'production';
    process.env.INTERNAL_SERVICE_TOKEN = 'token';
    const response = await handleInternalNotificationEvent({
      headers: { Authorization: 'Bearer token' },
      body: JSON.stringify({ eventType: 'CustomerPlan.Activated', payload: {} }),
    } as never);
    expect(response.statusCode).toBe(403);
  });

  it('rejects a missing bearer token', async () => {
    process.env.STAGE = 'dev';
    process.env.INTERNAL_SERVICE_TOKEN = 'token';
    const response = await handleInternalClockRules({
      headers: {},
      body: JSON.stringify({ operationalDate: '2027-01-02' }),
    } as never);
    expect(response.statusCode).toBe(401);
  });
});
