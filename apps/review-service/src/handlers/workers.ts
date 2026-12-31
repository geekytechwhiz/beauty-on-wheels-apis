import {
  createDefaultSqsDlqStrategy,
  NonRetryableError,
  onQueue,
  PACKAGE_VISIT_EVENT_SOURCE,
  PackageVisitCompletedEvent,
  PackageVisitCompletionReviewedEvent,
  type EventConsumerDeps,
} from '@api-hub/event-platform';
import type { DynamoDBStreamEvent } from 'aws-lambda';

import { getEligibilityService, type EligibilityService } from '../services/eligibility.service';
import { OutboxService } from '../services/outbox.service';

interface PackageVisitRef {
  planId: string;
  visitId: string;
  aggregateVersion: number;
}

/**
 * Booking visit events: EventBridge → SQS. The projection reads Booking again, so a repeated or
 * late event changes nothing. Contract violations go to the DLQ at once; other failures return to the queue.
 */
export function createVisitEventsHandler(
  deps: { consumer?: Partial<EventConsumerDeps>; eligibility?: Pick<EligibilityService, 'projectVisit'> } = {},
) {
  const strategy = createDefaultSqsDlqStrategy();
  return onQueue({
    operation: 'review.visitEvents.consume',
    consumer: {
      // Counted in SQS deliveries, 3 minutes apart: about 20 minutes of a Booking outage before the DLQ.
      retry: { maxAttempts: 8, strategy: 'exponential', delayMs: 200 },
      dlq: strategy ? { enabled: true, strategy } : { enabled: false },
      ...deps.consumer,
    },
    events: [PackageVisitCompletedEvent, PackageVisitCompletionReviewedEvent].map((schema) => ({
      schema,
      handler: async (input, event) => {
        if (event.source !== PACKAGE_VISIT_EVENT_SOURCE) {
          throw new NonRetryableError(`Unexpected event source ${event.source}`, { code: 'UNEXPECTED_EVENT_SOURCE' });
        }
        const { planId, visitId, aggregateVersion } = input as unknown as PackageVisitRef;
        await (deps.eligibility ?? getEligibilityService()).projectVisit(planId, visitId, aggregateVersion);
      },
    })),
  });
}

export const consumeVisitEvents = createVisitEventsHandler();

let outbox: OutboxService | undefined;
const getOutbox = () => (outbox ??= new OutboxService());

export const publishOutbox = async (event: DynamoDBStreamEvent) => getOutbox().publishStream(event.Records);

export const sweepOutbox = async () => getOutbox().sweep();
