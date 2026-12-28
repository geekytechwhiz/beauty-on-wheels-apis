import {
  createDefaultSqsDlqStrategy,
  NonRetryableError,
  onQueue,
  VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE,
  VENDOR_COMMITMENT_EVENT_SOURCE,
  VendorCommitmentActivatedEvent,
  VendorCommitmentCancelledEvent,
  VendorCommitmentUpdatedEvent,
  type EventConsumerDeps,
  type VendorCommitmentEventPayload,
} from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';

import { capacityInventoryConfig } from '../config';
import { SNAPSHOT_SOURCE } from '../domain/constants';
import { isCancelledSupply, supplyFromEventPayload } from '../domain/supply-snapshot';
import type { CapacityGenerationService } from '../services/capacity-generation.service';
import { CommitmentIntakeService } from '../services/commitment-intake.service';
import { getWorkforceRebalanceService, WorkforceRebalanceService } from '../services/workforce-rebalance.service';

const logger = createLogger({ service: 'availability-capacity-commitment-consumer', redactPII: true });

export const CAPACITY_COMMITMENT_CONSUMER_OPERATION = 'availability.capacityCommitment.consume';

export interface CapacityCommitmentConsumerDeps {
  consumer?: Partial<EventConsumerDeps>;
  intake?: CommitmentIntakeService;
  generation?: CapacityGenerationService;
  rebalance?: WorkforceRebalanceService;
  generateInline?: boolean;
  inlineBudgetMs?: number;
}

/**
 * VendorCommitmentActivated/Updated/Cancelled v1.0.0 from the Vendor event bus,
 * delivered EventBridge → SQS. Retryable failures return the message as a batch
 * item failure (SQS redrive applies); contract violations go to the DLQ.
 */
export function createCapacityCommitmentEventsHandler(deps: CapacityCommitmentConsumerDeps = {}) {
  const strategy = createDefaultSqsDlqStrategy();
  const resolveIntake = () => deps.intake ?? new CommitmentIntakeService();
  const resolveRebalance = () =>
    deps.rebalance ?? (deps.generation ? new WorkforceRebalanceService(undefined, deps.generation) : getWorkforceRebalanceService());

  const handle = async (
    input: VendorCommitmentEventPayload & { meta: { correlationId: string } },
    event: { eventId: string; eventType: string; source: string },
  ): Promise<void> => {
    const correlationId = input.meta?.correlationId;
    if (event.source !== VENDOR_COMMITMENT_EVENT_SOURCE) {
      throw new NonRetryableError(`Unexpected commitment event source ${event.source}`, { code: 'UNEXPECTED_EVENT_SOURCE' });
    }
    const supply = supplyFromEventPayload(input);
    if ((event.eventType === VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE) !== isCancelledSupply(supply)) {
      throw new NonRetryableError(
        `${event.eventType} does not match commitment status ${supply.status}`,
        { code: 'COMMITMENT_EVENT_STATUS_MISMATCH' },
      );
    }

    const result = await resolveIntake().ingest({
      supply,
      source: SNAPSHOT_SOURCE.EVENT,
      eventId: event.eventId,
      eventType: event.eventType,
      previousCommitmentVersion: input.previousCommitmentVersion,
      correlationId,
    });
    logger.info({ event: 'capacity_commitment_event_processed', ...result, eventId: event.eventId, correlationId });

    const config = capacityInventoryConfig();
    if (result.revision !== undefined && (deps.generateInline ?? config.generateInline)) {
      try {
        await resolveRebalance().generateAndRebalance(result.capacityPoolId, result.revision, deps.inlineBudgetMs ?? config.generationTimeBudgetMs);
      } catch (error) {
        // The job is durable; the generation worker resumes it.
        logger.warn({
          event: 'capacity_inline_generation_deferred',
          capacityPoolId: result.capacityPoolId,
          revision: result.revision,
          correlationId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  return onQueue({
    operation: CAPACITY_COMMITMENT_CONSUMER_OPERATION,
    consumer: {
      ...deps.consumer,
      retry: { maxAttempts: 5, strategy: 'exponential', delayMs: 500 },
      dlq: strategy ? { enabled: true, strategy } : { enabled: false },
      ...(deps.consumer?.dlq ? { dlq: deps.consumer.dlq } : {}),
    },
    events: [VendorCommitmentActivatedEvent, VendorCommitmentUpdatedEvent, VendorCommitmentCancelledEvent].map(
      (schema) => ({
        schema,
        handler: async (input, event) =>
          handle(input as VendorCommitmentEventPayload & { meta: { correlationId: string } }, event),
      }),
    ),
  });
}

export const handler = createCapacityCommitmentEventsHandler();
