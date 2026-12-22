import {
  createDynamoStreamHandler,
  type EventConsumerDeps,
} from '@api-hub/event-platform';
import type { DynamoDBStreamEvent } from 'aws-lambda';

import { routeVendorTableStream } from '../services/vendor-table-stream-router';
import { createCapacityCommitmentOutboxStreamHandler } from './capacity-commitment-outbox';

import { mapVendorProfileStreamRecord } from '../events/map-vendor-profile-stream';
import { VendorProfileStreamWorkEvent } from '../events/vendor-profile-stream.work';
import {
  processVendorProfileStreamWork,
  type ProcessVendorProfileStreamDeps,
} from '../services/vendor-profile-stream/process-vendor-profile-stream';

/**
 * Single vendor-table DynamoDB stream consumer.
 *
 * Physical name remains `${resourcePrefix}-vendor-email-verification-stream`.
 * Handles PROFILE INSERT/MODIFY for:
 * - trusted vendor account provisioning requests
 * - email-verification initiation (existing EventBridge → Email Service path)
 * and, via createVendorTableStreamHandler, capacity commitment outbox INSERTs.
 */
export function createVendorProfileStreamHandler(
  deps?: ProcessVendorProfileStreamDeps & {
    consumer?: Partial<EventConsumerDeps>;
  },
) {
  return createDynamoStreamHandler({
    operation: 'vendor.profile.stream.processed',
    consumer: {
      ...deps?.consumer,
      mapRawToBaseEvent: mapVendorProfileStreamRecord,
    },
    events: [
      {
        table: 'vendor',
        eventName: ['INSERT', 'MODIFY'],
        schema: VendorProfileStreamWorkEvent,
        handler: async (event) => {
          const { meta, ...payload } = event;
          await processVendorProfileStreamWork(
            {
              ...(payload as Parameters<
                typeof processVendorProfileStreamWork
              >[0]),
              correlationId: meta.correlationId,
            },
            {
              publishProvisioning: deps?.publishProvisioning,
              publishEmail: deps?.publishEmail,
              markEmailDispatched: deps?.markEmailDispatched,
            },
          );
        },
      },
    ],
  });
}

/** @deprecated Use createVendorProfileStreamHandler — retained for import stability. */
export const createVendorEmailVerificationRequestedStreamHandler =
  createVendorProfileStreamHandler;

/** Single table-stream entry point: PROFILE work plus capacity commitment outbox INSERTs. */
export function createVendorTableStreamHandler(handlers: {
  profile?: ReturnType<typeof createVendorProfileStreamHandler>;
  capacityOutbox?: ReturnType<typeof createCapacityCommitmentOutboxStreamHandler>;
} = {}) {
  const profile = handlers.profile ?? createVendorProfileStreamHandler();
  const capacityOutbox = handlers.capacityOutbox ?? createCapacityCommitmentOutboxStreamHandler();
  return (event: DynamoDBStreamEvent, context: Parameters<typeof profile>[1]) =>
    routeVendorTableStream(event, {
      profile: (routed) => profile(routed, context),
      capacityOutbox,
    });
}

export const handler = createVendorTableStreamHandler();
