import type { DynamoDBStreamEvent } from 'aws-lambda';
import { normalizeDynamoStreamRecord } from '@api-hub/event-platform';

import { getPackageAvailabilityService, type PackageAvailabilityService } from '../services/package-availability.service';

type BatchResponse = { batchItemFailures: Array<{ itemIdentifier: string }> };

/**
 * Inventory change data capture → projection invalidation. Records are batched
 * per invocation instead of routed one by one so a burst of bucket writes for a
 * pool costs a single invalidation; invalidation itself is idempotent.
 */
export function createPackageAvailabilityStreamHandler(service: () => PackageAvailabilityService = getPackageAvailabilityService) {
  return async (event: DynamoDBStreamEvent): Promise<BatchResponse> => {
    const changes = event.Records.map((record) => normalizeDynamoStreamRecord(record));
    const failed = await service().processInventoryChanges(changes);
    return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
  };
}

export const handler = createPackageAvailabilityStreamHandler();
