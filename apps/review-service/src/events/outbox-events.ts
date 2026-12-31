import {
  configureEventPlatform,
  EventBridgeAdapter,
  publishEvent,
  QUALITY_CASE_OPENED_EVENT_TYPE,
  QUALITY_CASE_REPORT_ADDED_EVENT_TYPE,
  QualityCaseOpenedEvent,
  QualityCaseReportAddedEvent,
  REVIEW_EVENT_SOURCE,
  REVIEW_EVENT_VERSION,
  REVIEW_REVISED_EVENT_TYPE,
  REVIEW_SUBMITTED_EVENT_TYPE,
  REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE,
  ReviewRevisedEvent,
  ReviewSubmittedEvent,
  ReviewTemplatePublishedEvent,
  type QualityCaseChangePayload,
  type ReviewChangePayload,
  type ReviewTemplatePublishedPayload,
} from '@api-hub/event-platform';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';

import { env } from '../configs/env.config';

export type OutboxEvent =
  | { eventType: typeof REVIEW_SUBMITTED_EVENT_TYPE | typeof REVIEW_REVISED_EVENT_TYPE; payload: ReviewChangePayload }
  | {
      eventType: typeof QUALITY_CASE_OPENED_EVENT_TYPE | typeof QUALITY_CASE_REPORT_ADDED_EVENT_TYPE;
      payload: QualityCaseChangePayload;
    }
  | { eventType: typeof REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE; payload: ReviewTemplatePublishedPayload };

export type OutboxRecord = OutboxEvent & { eventId: string; correlationId: string; createdAt: string };

/** PutEvents answers 200 even when it refused the entry. Without this check a lost event would look published. */
export function createCheckedEventBridgeClient(): EventBridgeClient {
  const client = new EventBridgeClient({});
  client.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const { FailedEntryCount: failed, Entries: entries } = result.output as {
        FailedEntryCount?: number;
        Entries?: Array<{ ErrorCode?: string }>;
      };
      if (failed) throw new Error(`EventBridge refused the event: ${entries?.[0]?.ErrorCode ?? 'unknown'}`);
      return result;
    },
    { step: 'initialize', name: 'refuseFailedEntries' },
  );
  return client;
}

let configured = false;

function ensureConfigured(): void {
  if (configured) return;
  if (!env.EVENT_BUS_NAME) throw new Error('EVENT_BUS_NAME is required to publish review events');
  configureEventPlatform({
    publishers: {
      eventbridge: new EventBridgeAdapter(
        { eventBusName: env.EVENT_BUS_NAME, source: REVIEW_EVENT_SOURCE },
        createCheckedEventBridgeClient(),
      ),
    },
    payloadSchemas: {
      [REVIEW_SUBMITTED_EVENT_TYPE]: { [REVIEW_EVENT_VERSION]: ReviewSubmittedEvent },
      [REVIEW_REVISED_EVENT_TYPE]: { [REVIEW_EVENT_VERSION]: ReviewRevisedEvent },
      [REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE]: { [REVIEW_EVENT_VERSION]: ReviewTemplatePublishedEvent },
      [QUALITY_CASE_OPENED_EVENT_TYPE]: { [REVIEW_EVENT_VERSION]: QualityCaseOpenedEvent },
      [QUALITY_CASE_REPORT_ADDED_EVENT_TYPE]: { [REVIEW_EVENT_VERSION]: QualityCaseReportAddedEvent },
    },
  });
  configured = true;
}

/** The outbox row's id is the event id, so consumers can drop a repeated delivery. */
export async function sendOutboxEvent(record: OutboxRecord): Promise<void> {
  ensureConfigured();
  const options = {
    eventId: record.eventId,
    idempotencyKey: record.eventId,
    timestamp: record.createdAt,
    meta: { correlationId: record.correlationId },
  };
  switch (record.eventType) {
    case REVIEW_SUBMITTED_EVENT_TYPE:
      return publishEvent(ReviewSubmittedEvent, record.payload, options);
    case REVIEW_REVISED_EVENT_TYPE:
      return publishEvent(ReviewRevisedEvent, record.payload, options);
    case REVIEW_TEMPLATE_PUBLISHED_EVENT_TYPE:
      return publishEvent(ReviewTemplatePublishedEvent, record.payload, options);
    case QUALITY_CASE_OPENED_EVENT_TYPE:
      return publishEvent(QualityCaseOpenedEvent, record.payload, options);
    case QUALITY_CASE_REPORT_ADDED_EVENT_TYPE:
      return publishEvent(QualityCaseReportAddedEvent, record.payload, options);
  }
}
