import {
  CapacityProposalClosedEvent,
  CapacityProposalSentEvent,
  CapacityShortfallDetectedEvent,
  createDefaultSqsDlqStrategy,
  CustomerPlanActivatedEvent,
  CustomerPlanCancelledEvent,
  CustomerPlanPaymentFailedEvent,
  CustomerPlanRenewalDueEvent,
  CustomerPlanRenewedEvent,
  CustomerPlanSwitchPaymentDueEvent,
  NonRetryableError,
  onQueue,
  PackageVisitCancelledEvent,
  PackageVisitCompletedEvent,
  PackageVisitCrewAssignmentChangedEvent,
  PackageVisitRescheduledEvent,
  PackageVisitStartedEvent,
  QualityCaseOpenedEvent,
  StaffAvailabilityChangedEvent,
  VendorCommitmentActivatedEvent,
  VisitIssueReportedEvent,
  VisitIssueUpdatedEvent,
  type EventConsumerDeps,
} from '@api-hub/event-platform';
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';

import { flags } from '../configs/env.config';
import { ClockRulesService } from '../services/clock-rules.service';
import { DeliveryService } from '../services/delivery.service';
import { getIngestService, type IngestService } from '../services/ingest.service';
import { ReceiptsService } from '../services/receipts.service';
import { RelayService } from '../services/relay.service';

/** Each event is accepted only from the service that owns it. The EventBridge rule lists the same types. */
export const SOURCE_EVENTS = {
  'booking-service': [
    CustomerPlanActivatedEvent,
    CustomerPlanCancelledEvent,
    CustomerPlanRenewalDueEvent,
    CustomerPlanRenewedEvent,
    CustomerPlanSwitchPaymentDueEvent,
    CustomerPlanPaymentFailedEvent,
    PackageVisitStartedEvent,
    PackageVisitCompletedEvent,
    PackageVisitRescheduledEvent,
    PackageVisitCancelledEvent,
    PackageVisitCrewAssignmentChangedEvent,
    VisitIssueReportedEvent,
    VisitIssueUpdatedEvent,
  ],
  'vendor-service': [CapacityProposalSentEvent, CapacityProposalClosedEvent, VendorCommitmentActivatedEvent],
  'availability-service': [CapacityShortfallDetectedEvent, StaffAvailabilityChangedEvent],
  'review-service': [QualityCaseOpenedEvent],
} as const;

/**
 * Owner events: EventBridge → SQS. Contract violations go to the DLQ; other failures return
 * the message to the queue.
 */
export function createIngressHandler(
  deps: { consumer?: Partial<EventConsumerDeps>; ingest?: Pick<IngestService, 'ingest'> } = {},
) {
  const strategy = createDefaultSqsDlqStrategy();
  return onQueue({
    operation: 'notification.sourceEvents.consume',
    consumer: {
      retry: { maxAttempts: 3, strategy: 'exponential', delayMs: 200 },
      dlq: strategy ? { enabled: true, strategy } : { enabled: false },
      ...deps.consumer,
    },
    events: Object.entries(SOURCE_EVENTS).flatMap(([source, schemas]) => schemas.map((schema) => ({
      schema,
      handler: async (input: unknown, event: { source: string; eventId: string; eventType: string; timestamp: string }) => {
        if (event.source !== source) {
          throw new NonRetryableError(`Unexpected event source ${event.source}`, { code: 'UNEXPECTED_EVENT_SOURCE' });
        }
        const { meta, ...payload } = input as { meta?: { correlationId?: string } };
        await (deps.ingest ?? getIngestService()).ingest({
          eventId: event.eventId,
          eventType: event.eventType,
          timestamp: event.timestamp,
          payload,
          correlationId: meta?.correlationId,
        });
      },
    }))),
  });
}

export const ingestSourceEvents = createIngressHandler();

let delivery: DeliveryService | undefined;

export const dispatchPushes = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  delivery ??= new DeliveryService();
  const failed = await delivery.deliverBatch(event.Records);
  return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
};

/** Every minute. Also finds work left over from a period when the tick was not running. */
export const relayDuePushes = async (): Promise<void> => {
  if (!flags.schedulerEnabled) return;
  await new RelayService().relayDue();
};

export const pollPushReceipts = async (): Promise<void> => {
  if (!flags.schedulerEnabled || !flags.pushEnabled) return;
  await new ReceiptsService().pollDue();
};

/** Every five minutes. An error is raised after all work was tried, so the alarm sees it. */
export const runClockRules = async (): Promise<void> => {
  if (!flags.schedulerEnabled || !flags.clockRulesEnabled) return;
  if (!flags.ingestEnabled && !flags.shadowMode) return;
  const { failed } = await new ClockRulesService().tick();
  if (failed > 0) throw new Error(`${failed} scheduled notifications failed and will be retried`);
};
