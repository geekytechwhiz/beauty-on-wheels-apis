import '../testing/capacity-test-env.test-helper';

import { vendorCommitmentIdempotencyKey } from '@api-hub/event-platform';
import type { SQSEvent, SQSRecord } from 'aws-lambda';

import { buildEventPayload, buildSupply } from '../testing/supply-fixtures.test-helper';
import type { CommitmentIntakeService } from '../services/commitment-intake.service';
import type { CapacityGenerationService } from '../services/capacity-generation.service';
import { createCapacityCommitmentEventsHandler } from './capacity-commitment-events';

jest.mock('@api-hub/observability', () => ({
  ...jest.requireActual('@api-hub/observability'),
  publishMiddlewarePipelineMetrics: jest.fn(),
}));

const lambdaContext = { awsRequestId: 'req-1', getRemainingTimeInMillis: () => 300_000 };

function record(
  detailType: string,
  payload: Record<string, unknown>,
  options: { messageId?: string; source?: string; eventId?: string } = {},
): SQSRecord {
  const supplyVersion = payload.commitmentVersion as number;
  const detail = {
    eventId: options.eventId ?? `evt-${supplyVersion}`,
    eventType: detailType,
    eventVersion: '1.0.0',
    timestamp: '2027-01-01T00:00:00.000Z',
    source: options.source ?? 'vendor-service',
    idempotencyKey: vendorCommitmentIdempotencyKey(payload.commitmentId as string, supplyVersion),
    payload,
    meta: { correlationId: 'corr-1' },
  };
  return {
    messageId: options.messageId ?? 'mid-1',
    receiptHandle: 'rh',
    body: JSON.stringify({
      version: '0',
      id: 'eb-1',
      'detail-type': detailType,
      source: options.source ?? 'vendor-service',
      account: '123456789012',
      time: '2027-01-01T00:00:00Z',
      region: 'ap-south-1',
      resources: [],
      detail,
    }),
    attributes: {
      ApproximateReceiveCount: '1',
      SentTimestamp: '1',
      SenderId: 'events',
      ApproximateFirstReceiveTimestamp: '1',
    },
    messageAttributes: {},
    md5OfBody: 'x',
    eventSource: 'aws:sqs',
    eventSourceARN: 'arn:aws:sqs:ap-south-1:123456789012:capacity-commitments',
    awsRegion: 'ap-south-1',
  };
}

function setup(ingestImpl?: jest.Mock) {
  const ingest =
    ingestImpl ??
    jest.fn(async (input: { supply: { capacityPoolId: string; commitmentId: string; commitmentVersion: number } }) => ({
      outcome: 'applied',
      capacityPoolId: input.supply.capacityPoolId,
      commitmentId: input.supply.commitmentId,
      commitmentVersion: input.supply.commitmentVersion,
      revision: 1,
    }));
  const run = jest.fn(async () => ({ outcome: 'ready' }));
  const dlq = { send: jest.fn(async () => undefined) };
  const handler = createCapacityCommitmentEventsHandler({
    intake: { ingest } as unknown as CommitmentIntakeService,
    generation: { run } as unknown as CapacityGenerationService,
    generateInline: true,
    inlineBudgetMs: 1_000,
    consumer: { dlq: { enabled: true, strategy: dlq } },
  });
  return { handler, ingest, run, dlq };
}

describe('capacity commitment event consumer', () => {
  it('P2-T01 consumes VendorCommitmentActivated from an EventBridge-to-SQS envelope and generates inline', async () => {
    const { handler, ingest, run } = setup();
    const supply = buildSupply();
    const event: SQSEvent = { Records: [record('VendorCommitmentActivated', buildEventPayload(supply))] };

    const out = await handler(event, lambdaContext);

    expect(out.batchItemFailures).toEqual([]);
    expect(ingest).toHaveBeenCalledWith(
      expect.objectContaining({ supply, source: 'event', eventId: 'evt-1', eventType: 'VendorCommitmentActivated', correlationId: 'corr-1' }),
    );
    expect(run).toHaveBeenCalledWith('pool-1', 1, 1_000);
  });

  it('dead-letters an event whose type contradicts the commitment status', async () => {
    const { handler, ingest, dlq } = setup();
    const payload = buildEventPayload(buildSupply({ status: 'ACTIVE' }));
    const out = await handler({ Records: [record('VendorCommitmentCancelled', payload)] }, lambdaContext);
    expect(ingest).not.toHaveBeenCalled();
    expect(dlq.send).toHaveBeenCalledTimes(1);
    expect(out.batchItemFailures).toEqual([]);
  });

  it('dead-letters a payload that violates the v1.0.0 contract', async () => {
    const { handler, ingest, dlq } = setup();
    const payload = { ...buildEventPayload(buildSupply()), operationalBufferPercent: 250 };
    await handler({ Records: [record('VendorCommitmentUpdated', payload)] }, lambdaContext);
    expect(ingest).not.toHaveBeenCalled();
    expect(dlq.send).toHaveBeenCalledTimes(1);
  });

  it('dead-letters events from an unexpected source', async () => {
    const { handler, ingest, dlq } = setup();
    await handler(
      { Records: [record('VendorCommitmentActivated', buildEventPayload(buildSupply()), { source: 'someone-else' })] },
      lambdaContext,
    );
    expect(ingest).not.toHaveBeenCalled();
    expect(dlq.send).toHaveBeenCalledTimes(1);
  });

  it('returns only the failed message for transport retry when intake fails transiently', async () => {
    const ingest = jest.fn(async (input: { supply: { commitmentVersion: number } }) => {
      if (input.supply.commitmentVersion === 2) throw new Error('ProvisionedThroughputExceeded');
      return { outcome: 'duplicate', capacityPoolId: 'pool-1', commitmentId: 'commitment-1', commitmentVersion: 1 };
    });
    const { handler, run } = setup(ingest as unknown as jest.Mock);
    const out = await handler(
      {
        Records: [
          record('VendorCommitmentActivated', buildEventPayload(buildSupply()), { messageId: 'ok' }),
          record('VendorCommitmentUpdated', buildEventPayload(buildSupply({ commitmentVersion: 2 })), {
            messageId: 'retry-me',
            eventId: 'evt-2',
          }),
        ],
      },
      lambdaContext,
    );
    expect(out.batchItemFailures).toEqual([{ itemIdentifier: 'retry-me' }]);
    expect(run).not.toHaveBeenCalled();
  });

  it('acknowledges the message when inline generation fails; the worker resumes the job', async () => {
    const { handler, run } = setup();
    run.mockRejectedValueOnce(new Error('lease contention'));
    const out = await handler(
      { Records: [record('VendorCommitmentActivated', buildEventPayload(buildSupply()))] },
      lambdaContext,
    );
    expect(out.batchItemFailures).toEqual([]);
  });
});
