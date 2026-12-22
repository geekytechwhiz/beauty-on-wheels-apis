/* eslint-disable mvrx/no-direct-dynamodb */
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';

import { CapacityCommitmentOutboxDdbItem } from '../domain/commitment-supply';
import {
  createCapacityCommitmentOutboxReplayHandler,
  createCapacityCommitmentOutboxStreamHandler,
} from '../handlers/capacity-commitment-outbox';
import { createVendorTableStreamHandler } from '../handlers/vendor-email-verification-stream';
import { CapacityCommitmentOutboxRepository } from '../repositories/capacity-commitment-outbox.repository';
import { CapacityCommitmentOutboxPublisher } from './capacity-commitment-outbox.publisher';

const NOW = new Date('2026-11-01T10:00:00.000Z');

function outbox(version: number, overrides: Partial<CapacityCommitmentOutboxDdbItem> = {}): CapacityCommitmentOutboxDdbItem {
  return {
    PK: 'VENDOR#vendor-1',
    SK: `CAPACITY_EVENT#cmt-1#00000${version}`,
    entityType: 'CapacityCommitmentOutboxEvent',
    eventId: `evt_${version}`,
    eventType: version === 1 ? 'VendorCommitmentActivated' : 'VendorCommitmentUpdated',
    eventVersion: '1.0.0',
    idempotencyKey: `VendorCommitment:cmt-1:${version}`,
    correlationId: 'corr-1',
    vendorId: 'vendor-1',
    commitmentId: 'cmt-1',
    commitmentVersion: version,
    payload: { commitmentId: 'cmt-1', commitmentVersion: version } as CapacityCommitmentOutboxDdbItem['payload'],
    status: 'pending',
    publishAttempts: 0,
    createdAt: '2026-11-01T09:00:00.000Z',
    GSI1PK: 'CAPACITY_EVENT_PENDING',
    GSI1SK: `2026-11-01T09:00:00.000Z#evt_${version}`,
    ...overrides,
  };
}

function streamEvent(items: object[], eventName: 'INSERT' | 'MODIFY' = 'INSERT'): DynamoDBStreamEvent {
  return {
    Records: items.map((item, index) => ({
      eventName,
      dynamodb: {
        SequenceNumber: String(100 + index),
        NewImage: marshall(item as Record<string, unknown>, { removeUndefinedValues: true }),
      },
    })),
  } as unknown as DynamoDBStreamEvent;
}

describe('CapacityCommitmentOutboxPublisher', () => {
  let rows: Map<string, CapacityCommitmentOutboxDdbItem>;
  let repository: jest.Mocked<CapacityCommitmentOutboxRepository>;
  let send: jest.Mock;
  let publisher: CapacityCommitmentOutboxPublisher;

  beforeEach(() => {
    rows = new Map([[outbox(1).SK, outbox(1)], [outbox(2).SK, outbox(2)]]);
    repository = {
      getOutbox: jest.fn(async (key: { SK: string }) => rows.get(key.SK) ?? null),
      listPending: jest.fn(async () => [...rows.values()].filter((row) => row.status === 'pending')),
      markPublished: jest.fn(async (key: { SK: string }) => {
        const row = rows.get(key.SK);
        if (row && row.status === 'pending') {
          const next: CapacityCommitmentOutboxDdbItem = { ...row, status: 'published', publishedAt: NOW.toISOString() };
          delete next.GSI1PK;
          delete next.GSI1SK;
          rows.set(key.SK, next);
        }
      }),
      recordFailure: jest.fn(async (key: { SK: string }, error: string) => {
        const row = rows.get(key.SK);
        if (row) rows.set(key.SK, { ...row, publishAttempts: row.publishAttempts + 1, lastError: error });
      }),
    } as unknown as jest.Mocked<CapacityCommitmentOutboxRepository>;
    send = jest.fn().mockResolvedValue(undefined);
    publisher = new CapacityCommitmentOutboxPublisher(repository, send, () => NOW);
  });

  it('sends with the stable eventId and idempotency key, then marks the row published', async () => {
    await publisher.publish(outbox(1));

    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      eventId: 'evt_1',
      idempotencyKey: 'VendorCommitment:cmt-1:1',
      correlationId: 'corr-1',
    }));
    expect(rows.get(outbox(1).SK)).toMatchObject({ status: 'published' });
    expect(rows.get(outbox(1).SK)).not.toHaveProperty('GSI1PK');
  });

  it('T14: a duplicate delivery of a published row is not re-sent', async () => {
    await publisher.publish(outbox(1));
    await publisher.publish(rows.get(outbox(1).SK) as CapacityCommitmentOutboxDdbItem);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it('T14: a redelivered stream record (stale pending image) re-sends the same eventId only', async () => {
    const handler = createCapacityCommitmentOutboxStreamHandler(() => publisher);

    await handler(streamEvent([outbox(1)]));
    await handler(streamEvent([outbox(1)]));

    const eventIds = send.mock.calls.map(([item]) => item.eventId);
    expect(new Set(eventIds)).toEqual(new Set(['evt_1']));
    expect(repository.markPublished).toHaveBeenCalledTimes(2);
    expect(rows.get(outbox(1).SK)?.status).toBe('published');
  });

  it('T15: a publish failure leaves the row pending, records the error, and the sweep recovers it', async () => {
    send.mockRejectedValueOnce(new Error('EventBridge throttled'));

    await expect(publisher.publish(outbox(1))).rejects.toThrow('EventBridge throttled');
    expect(rows.get(outbox(1).SK)).toMatchObject({ status: 'pending', publishAttempts: 1, lastError: 'EventBridge throttled' });

    const summary = await publisher.replayPending({ minAgeMs: 5 * 60 * 1000, limit: 50 });

    expect(repository.listPending).toHaveBeenCalledWith({ createdBefore: '2026-11-01T09:55:00.000Z', limit: 50 });
    expect(summary).toEqual({ scanned: 2, published: 2, failed: 0 });
    expect(rows.get(outbox(1).SK)?.status).toBe('published');
  });

  it('T15: the stream handler reports the failed record and stops so later versions are not sent first', async () => {
    send.mockRejectedValueOnce(new Error('down'));
    const handler = createCapacityCommitmentOutboxStreamHandler(() => publisher);

    const result = await handler(streamEvent([outbox(1), outbox(2)]));

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '100' }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows.get(outbox(2).SK)?.status).toBe('pending');
  });

  it('ignores MODIFY records and other entity types', async () => {
    const handler = createCapacityCommitmentOutboxStreamHandler(() => publisher);

    await handler(streamEvent([outbox(1)], 'MODIFY'));
    await handler(streamEvent([{ ...outbox(1), entityType: 'Vendor' }]));

    expect(send).not.toHaveBeenCalled();
  });

  it('the scheduled replay throws while rows remain unpublished so the alarm fires', async () => {
    send.mockRejectedValue(new Error('still down'));
    const replay = createCapacityCommitmentOutboxReplayHandler(() => publisher);

    await expect(replay()).rejects.toThrow('2 of 2 events still unpublished');
    expect(rows.get(outbox(1).SK)?.status).toBe('pending');

    send.mockResolvedValue(undefined);
    await expect(replay()).resolves.toEqual({ scanned: 2, published: 2, failed: 0 });
  });

  it('the sweep skips rows another worker already published', async () => {
    repository.listPending.mockResolvedValueOnce([outbox(1)]);
    rows.set(outbox(1).SK, { ...outbox(1), status: 'published' });

    const summary = await publisher.replayPending({ minAgeMs: 0, limit: 10 });

    expect(summary).toEqual({ scanned: 1, published: 0, failed: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('vendor-table stream routing', () => {
  const profileRecord = {
    eventID: 'profile-1',
    eventName: 'MODIFY',
    dynamodb: { SequenceNumber: '200', NewImage: marshall({ PK: 'VENDOR#vendor-1', SK: 'PROFILE', entityType: 'Vendor' }) },
  };
  const outboxRecord = {
    eventID: 'outbox-1',
    eventName: 'INSERT',
    dynamodb: { SequenceNumber: '201', NewImage: marshall(outbox(1) as unknown as Record<string, unknown>, { removeUndefinedValues: true }) },
  };

  it('sends outbox INSERTs to the outbox publisher and everything else to the profile handler', async () => {
    const profile = jest.fn().mockResolvedValue({ batchItemFailures: [{ itemIdentifier: 'profile-1' }] });
    const capacityOutbox = jest.fn().mockResolvedValue({ batchItemFailures: [{ itemIdentifier: '201' }] });
    const handler = createVendorTableStreamHandler({ profile, capacityOutbox });

    const result = await handler({ Records: [profileRecord, outboxRecord] } as unknown as DynamoDBStreamEvent, {} as never);

    expect(capacityOutbox).toHaveBeenCalledWith({ Records: [outboxRecord] });
    expect(profile).toHaveBeenCalledWith({ Records: [profileRecord] }, {});
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: '201' }, { itemIdentifier: 'profile-1' }]);
  });

  it('passes profile-only batches through untouched', async () => {
    const profile = jest.fn().mockResolvedValue({ batchItemFailures: [] });
    const capacityOutbox = jest.fn();
    const event = { Records: [profileRecord] } as unknown as DynamoDBStreamEvent;

    await createVendorTableStreamHandler({ profile, capacityOutbox })(event, {} as never);

    expect(profile).toHaveBeenCalledWith(event, {});
    expect(capacityOutbox).not.toHaveBeenCalled();
  });
});
