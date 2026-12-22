import type { DynamoDBBatchResponse, DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';

import { CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE } from '../utils/constants/vendor-key-builder';

type StreamRoute = (event: DynamoDBStreamEvent) => Promise<DynamoDBBatchResponse>;

function isCapacityOutboxRecord(record: DynamoDBRecord): boolean {
  return record.eventName === 'INSERT'
    && record.dynamodb?.NewImage?.entityType?.S === CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE;
}

/**
 * The vendor table allows one stream consumer, so capacity commitment outbox INSERTs
 * share it with PROFILE work. Profile-only batches pass through untouched; failures
 * from both routes are merged.
 */
export async function routeVendorTableStream(
  event: DynamoDBStreamEvent,
  routes: { profile: StreamRoute; capacityOutbox: StreamRoute },
): Promise<DynamoDBBatchResponse> {
  const records = event.Records ?? [];
  const outboxRecords = records.filter(isCapacityOutboxRecord);
  if (outboxRecords.length === 0) {
    return routes.profile(event);
  }
  const otherRecords = records.filter((record) => !isCapacityOutboxRecord(record));
  const [outboxResult, profileResult] = await Promise.all([
    routes.capacityOutbox({ Records: outboxRecords }),
    otherRecords.length > 0
      ? routes.profile({ Records: otherRecords })
      : Promise.resolve({ batchItemFailures: [] }),
  ]);
  return {
    batchItemFailures: [...outboxResult.batchItemFailures, ...profileResult.batchItemFailures],
  };
}
