import { readFileSync } from 'fs';
import { join } from 'path';

import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';

import { UserPreferencesClient } from '../integrations/internal-http.client';
import { closuresForEvent, rulesForEvent } from '../domain/rules';
import { createIngressHandler, pollPushReceipts, relayDuePushes, runClockRules, SOURCE_EVENTS } from './workers';

const cancelled = {
  planId: 'plan-1',
  customerId: 'user-1',
  vendorId: 'vendor-1',
  offeringId: 'offering-1',
  requestedBy: 'customer',
  requestedAt: '2026-12-29T09:00:00.000Z',
  effectiveDate: '2026-12-30',
  aggregateVersion: 3,
};

function record(messageId: string, payload: object, source = 'booking-service'): SQSRecord {
  const detail = {
    eventId: `event-${messageId}`,
    eventType: 'CustomerPlan.Cancelled',
    eventVersion: '1.0.0',
    timestamp: '2026-12-29T09:00:00.000Z',
    source,
    idempotencyKey: `CustomerPlan.Cancelled:${messageId}`,
    payload,
    meta: { correlationId: 'correlation-1' },
  };
  return {
    messageId,
    receiptHandle: 'receipt',
    body: JSON.stringify({
      version: '0', id: messageId, 'detail-type': detail.eventType, source, account: '1',
      time: detail.timestamp, region: 'ap-south-1', resources: [], detail,
    }),
    attributes: { ApproximateReceiveCount: '1', SentTimestamp: '0', SenderId: 'events', ApproximateFirstReceiveTimestamp: '0' },
    messageAttributes: {},
    md5OfBody: '',
    eventSource: 'aws:sqs',
    eventSourceARN: 'arn:aws:sqs:ap-south-1:1:ingress',
    awsRegion: 'ap-south-1',
  };
}

describe('source event consumer', () => {
  const publish = jest.fn().mockResolvedValue(undefined);
  const ingest = jest.fn();
  const run = (...records: SQSRecord[]): Promise<SQSBatchResponse> =>
    createIngressHandler({
      ingest: { ingest },
      consumer: { dlq: { enabled: true, strategy: { publish } as never }, retry: { maxAttempts: 1, strategy: 'fixed', delayMs: 1 } },
    })({ Records: records } as SQSEvent, { awsRequestId: 'request-1', getRemainingTimeInMillis: () => 10_000 } as never);

  beforeEach(() => { jest.clearAllMocks(); ingest.mockResolvedValue({ decision: 'created', notificationId: 'n-1' }); });

  it('passes a valid booking event to ingest', async () => {
    expect((await run(record('m1', cancelled))).batchItemFailures).toEqual([]);
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'CustomerPlan.Cancelled',
      timestamp: '2026-12-29T09:00:00.000Z',
      payload: expect.objectContaining({ planId: 'plan-1', customerId: 'user-1' }),
    }));
  });

  it('never ingests an event that breaks the contract or comes from another source', async () => {
    await run(record('m1', { ...cancelled, customerId: undefined }), record('m2', cancelled, 'someone-else'));
    expect(ingest).not.toHaveBeenCalled();
  });

  it('returns only the message that failed', async () => {
    ingest.mockRejectedValueOnce(new Error('table throttled'));
    const { batchItemFailures } = await run(record('m1', cancelled), record('m2', { ...cancelled, planId: 'plan-2' }));
    expect(batchItemFailures).toHaveLength(1);
    expect(ingest).toHaveBeenCalledTimes(2);
  });
});

describe('event routing', () => {
  const types = Object.values(SOURCE_EVENTS).flatMap((schemas) => schemas.map((schema) => schema.__meta.eventType as string));

  it('is the same in the EventBridge rules and the consumer', () => {
    const config = readFileSync(join(__dirname, '../../serverless.yml'), 'utf8');
    const routed = [...config.matchAll(/detail-type:\n((?: +- .+\n)+)/g)].flatMap((match) => match[1].trim().split(/\n\s+/).map((line) => line.replace('- ', '')));
    expect(routed.sort()).toEqual([...types].sort());
  });

  it('accepts only events that a rule or an ending uses', () => {
    const unused = types.filter((type) => rulesForEvent(type).length === 0 && closuresForEvent(type, { proposalId: 'p' }).length === 0);
    expect(unused).toEqual([]);
  });
});

describe('scheduled workers', () => {
  it('do nothing while their flags are off', async () => {
    // Neither a table nor a queue is configured here, so any work would throw.
    await expect(relayDuePushes()).resolves.toBeUndefined();
    await expect(pollPushReceipts()).resolves.toBeUndefined();
    await expect(runClockRules()).resolves.toBeUndefined();
  });
});

describe('user preferences client', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  const configure = () =>
    Object.assign(process.env, { USER_BASE_URL: 'https://user.test/dev/', INTERNAL_SERVICE_TOKEN: 'internal-token' });
  const respond = (body: unknown, status = 200) => jest.fn(async () => new Response(JSON.stringify(body), { status }));

  it('reads the owner contract with the internal token', async () => {
    configure();
    const fetcher = respond({ data: { userId: 'u/1', push: false, sms: true, timezone: 'Asia/Kolkata' } });
    expect(await new UserPreferencesClient(fetcher).get('u/1')).toEqual({ push: false, timezone: 'Asia/Kolkata' });
    expect(fetcher).toHaveBeenCalledWith(
      'https://user.test/dev/users/u%2F1/preferences',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer internal-token' }) }),
    );
  });

  it.each([
    ['an error status', respond({}, 403)],
    ['an unexpected body', respond({ data: { push: 'yes' } })],
    ['a network failure', jest.fn(async () => { throw new TypeError('fetch failed'); })],
  ])('never guesses a preference after %s', async (_name, fetcher) => {
    configure();
    await expect(new UserPreferencesClient(fetcher as never).get('u1')).rejects.toMatchObject({ statusCode: 503 });
  });

  it('refuses to call without configuration', async () => {
    delete process.env.USER_BASE_URL;
    const fetcher = respond({});
    await expect(new UserPreferencesClient(fetcher).get('u1')).rejects.toMatchObject({ statusCode: 503 });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
