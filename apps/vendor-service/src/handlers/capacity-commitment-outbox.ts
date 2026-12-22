import type { DynamoDBBatchResponse, DynamoDBStreamEvent } from 'aws-lambda';

import {
  CapacityCommitmentOutboxPublisher,
  getCapacityCommitmentOutboxPublisher,
} from '../services/capacity-commitment-outbox.publisher';

const REPLAY_MIN_AGE_MS = 5 * 60 * 1000;
const REPLAY_BATCH_LIMIT = 50;

/**
 * Publishes capacity outbox INSERTs routed from the vendor-table stream consumer.
 * After retries the batch goes to the stream DLQ and the row stays pending for the
 * scheduled replay.
 */
export function createCapacityCommitmentOutboxStreamHandler(
  publisher: () => CapacityCommitmentOutboxPublisher = getCapacityCommitmentOutboxPublisher,
) {
  return async (event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> => ({
    batchItemFailures: await publisher().publishStreamRecords(event.Records ?? []),
  });
}

/**
 * Scheduled recovery: republishes rows still pending after REPLAY_MIN_AGE_MS.
 * Throws when any row still fails so the function Errors alarm fires.
 */
export function createCapacityCommitmentOutboxReplayHandler(
  publisher: () => CapacityCommitmentOutboxPublisher = getCapacityCommitmentOutboxPublisher,
) {
  return async () => {
    const summary = await publisher().replayPending({
      minAgeMs: REPLAY_MIN_AGE_MS,
      limit: REPLAY_BATCH_LIMIT,
    });
    if (summary.failed > 0) {
      throw new Error(`Capacity commitment outbox replay: ${summary.failed} of ${summary.scanned} events still unpublished`);
    }
    return summary;
  };
}

export const replayHandler = createCapacityCommitmentOutboxReplayHandler();
