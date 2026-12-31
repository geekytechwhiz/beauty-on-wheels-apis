import { describeWithDynamo, reviewTable } from '../testing/review-table.test-helper';

import { randomUUID } from 'crypto';

import type { OutboxRecord } from '../events/outbox-events';
import { OutboxRepository } from '../repositories/outbox.repository';
import { OutboxService } from '../services/outbox.service';
import { createVisitEventsHandler } from './workers';

const visitEvent = (overrides: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) => ({
  eventId: randomUUID(),
  eventType: 'PackageVisit.Completed',
  eventVersion: '1.0.0',
  source: 'booking-service',
  timestamp: '2026-01-05T04:00:00.000Z',
  idempotencyKey: randomUUID(),
  meta: { correlationId: 'correlation-1' },
  payload: {
    visitId: 'visit-1', planId: 'plan-1', customerId: 'customer-1', vendorId: 'vendor-1', aggregateVersion: 5,
    completedAt: '2026-01-05T04:00:00.000Z', ...payload,
  },
  ...overrides,
});

const sqs = (...events: object[]) => ({
  Records: events.map((detail, index) => ({
    messageId: `message-${index}`,
    receiptHandle: 'receipt',
    body: JSON.stringify({ 'detail-type': (detail as { eventType: string }).eventType, source: 'booking-service', detail }),
    attributes: { ApproximateReceiveCount: '1' },
    messageAttributes: {},
    eventSource: 'aws:sqs',
  })),
}) as never;

describe('visit event consumer', () => {
  const run = async (projectVisit: jest.Mock, events: object[], maxAttempts = 2) => {
    const dead: unknown[] = [];
    const handler = createVisitEventsHandler({
      eligibility: { projectVisit },
      consumer: {
        retry: { maxAttempts, strategy: 'fixed', delayMs: 1 },
        dlq: { enabled: true, strategy: { send: async (message: unknown) => { dead.push(message); } } } as never,
      },
    });
    const result = (await handler(sqs(...events), { awsRequestId: 'request-1' } as never)) as { batchItemFailures: Array<{ itemIdentifier: string }> };
    return { failed: result.batchItemFailures.map((item) => item.itemIdentifier), dead };
  };

  it('projects the visit that the event names', async () => {
    const project = jest.fn().mockResolvedValue(null);
    expect(await run(project, [visitEvent()])).toEqual({ failed: [], dead: [] });
    expect(project).toHaveBeenCalledWith('plan-1', 'visit-1', 5);
  });

  it('returns only the failed message to the queue', async () => {
    const project = jest.fn().mockRejectedValueOnce(new Error('Booking is down')).mockResolvedValue(null);
    const { failed, dead } = await run(project, [visitEvent(), visitEvent({}, { visitId: 'visit-2' })]);
    expect(failed).toEqual(['message-0']);
    expect(dead).toEqual([]);
  });

  it('dead-letters a message that failed on its last delivery', async () => {
    const { failed, dead } = await run(jest.fn().mockRejectedValue(new Error('Booking is down')), [visitEvent()], 1);
    expect(failed).toEqual([]);
    expect(dead).toHaveLength(1);
  });

  it('never projects an event with another source or a broken payload', async () => {
    const project = jest.fn();
    const { dead } = await run(project, [visitEvent({ source: 'someone-else' }), visitEvent({}, { visitId: undefined })]);
    expect(project).not.toHaveBeenCalled();
    expect(dead).toHaveLength(2);
  });
});

describeWithDynamo('outbox (DynamoDB Local)', () => {
  const add = (minutesAgo: number) => {
    const eventId = randomUUID();
    const now = new Date(Date.now() - minutesAgo * 60_000);
    const item = new OutboxRepository().outboxPut(
      {
        eventType: 'Review.Submitted',
        payload: {
          reviewId: eventId, revision: 1, subjectType: 'packageVisit', planId: 'plan-1', visitId: 'visit-1',
          customerId: 'customer-1', vendorId: 'vendor-1', occurredAt: now.toISOString(), origin: 'live',
        },
      },
      'correlation-1',
      now,
    ).Put!.Item as Record<string, unknown> & { eventId: string };
    return reviewTable.put(item).then(() => item);
  };
  const stored = async (eventId: string) => (await reviewTable.rows('ReviewOutbox')).find((row) => row.eventId === eventId);
  const streamRecord = (item: Record<string, unknown>, SequenceNumber: string) => ({
    eventName: 'INSERT' as const,
    dynamodb: {
      SequenceNumber,
      NewImage: {
        entityType: { S: 'ReviewOutbox' }, eventId: { S: item.eventId as string }, eventType: { S: item.eventType as string },
        correlationId: { S: 'correlation-1' }, createdAt: { S: item.createdAt as string }, payload: { M: {} },
      },
    },
  });

  beforeAll(() => reviewTable.create());
  afterAll(() => reviewTable.drop());

  it('publishes from the stream, stops at a failure, and leaves the rest pending', async () => {
    const items = [await add(0), await add(0), await add(0)];
    const sent: string[] = [];
    const service = new OutboxService(undefined, async (record: OutboxRecord) => {
      if (record.eventId === items[1].eventId) throw new Error('bus refused');
      sent.push(record.eventId);
    });
    const result = await service.publishStream(items.map((item, index) => streamRecord(item, `${index}`)));
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '1' }]);
    expect(sent).toEqual([items[0].eventId]);
    expect(await stored(items[0].eventId)).toMatchObject({ publishedAt: expect.any(String), ttl: expect.any(Number) });
    expect((await stored(items[0].eventId))?.GSI2PK).toBeUndefined();
    expect((await stored(items[1].eventId))?.publishedAt).toBeUndefined();
  });

  it('sweeps old events only, raises an error while one is stuck, and recovers', async () => {
    const [old, fresh] = [await add(10), await add(0)];
    let broken = true;
    const sent: string[] = [];
    const service = new OutboxService(undefined, async (record) => {
      if (broken) throw new Error('bus refused');
      sent.push(record.eventId);
    });
    await expect(service.sweep()).rejects.toThrow('could not be published');
    broken = false;
    await service.sweep();
    expect(sent).toContain(old.eventId);
    expect(sent).not.toContain(fresh.eventId);
    sent.length = 0;
    await service.sweep();
    expect(sent).toEqual([]);
  });
});
