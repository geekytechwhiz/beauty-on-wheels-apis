import { createChildLogger, createLogger } from '@api-hub/observability';
import {
  CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE,
  CAPACITY_PROPOSAL_SENT_EVENT_TYPE,
  CapacityProposalClosedEvent,
  CapacityProposalSentEvent,
  VENDOR_COMMITMENT_EVENTS,
  publishEvent,
} from '@api-hub/event-platform';
import type { DynamoDBBatchResponse, DynamoDBRecord } from 'aws-lambda';

import type { CapacityOutboxDdbItem } from '../domain/capacity-proposal-events';
import { OUTBOX_STATUS } from '../domain/commitment-supply';
import { ensureVendorEventPlatform } from '../events/configure-vendor-event-platform';
import {
  CapacityCommitmentOutboxRepository,
  getCapacityCommitmentOutboxRepository,
  outboxItemFromStreamRecord,
} from '../repositories/capacity-commitment-outbox.repository';

const logger = createChildLogger(
  createLogger({ service: 'capacity-commitment-outbox', redactPII: true }),
  { service: 'CapacityCommitmentOutboxPublisher' },
);

export type CommitmentEventSender = (item: CapacityOutboxDdbItem) => Promise<void>;

/** EventBridge send with the outbox row's stable eventId and idempotencyKey. */
export const sendCommitmentEvent: CommitmentEventSender = async (item) => {
  ensureVendorEventPlatform();
  const options = {
    eventId: item.eventId,
    idempotencyKey: item.idempotencyKey,
    timestamp: item.createdAt,
    meta: { correlationId: item.correlationId },
  };
  if (item.eventType === CAPACITY_PROPOSAL_SENT_EVENT_TYPE) {
    await publishEvent(CapacityProposalSentEvent, item.payload, options);
    return;
  }
  if (item.eventType === CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE) {
    await publishEvent(CapacityProposalClosedEvent, item.payload, options);
    return;
  }
  const definition = VENDOR_COMMITMENT_EVENTS[item.eventType];
  if (!definition) {
    throw new Error(`Unknown commitment event type ${item.eventType}`);
  }
  await publishEvent(definition, item.payload, options);
};

export interface ReplaySummary {
  scanned: number;
  published: number;
  failed: number;
}

/**
 * Delivery is at-least-once: a crash between send and markPublished resends the
 * same eventId/idempotencyKey, which consumers dedupe on.
 */
export class CapacityCommitmentOutboxPublisher {
  constructor(
    private readonly repository: CapacityCommitmentOutboxRepository = getCapacityCommitmentOutboxRepository(),
    private readonly sendEvent: CommitmentEventSender = sendCommitmentEvent,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async publish(item: CapacityOutboxDdbItem): Promise<void> {
    if (item.status === OUTBOX_STATUS.PUBLISHED) {
      return;
    }
    try {
      await this.sendEvent(item);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({
        event: 'capacity_commitment_event_publish_failed',
        eventId: item.eventId,
        eventType: item.eventType,
        commitmentId: item.commitmentId,
        proposalId: 'proposalId' in item ? item.proposalId : undefined,
        commitmentVersion: item.commitmentVersion,
        correlationId: item.correlationId,
        error: message,
      });
      await this.repository.recordFailure(item, message);
      throw err;
    }
    await this.repository.markPublished(item, this.now().toISOString());
    logger.info({
      event: 'capacity_commitment_event_published',
      eventId: item.eventId,
      eventType: item.eventType,
      commitmentId: item.commitmentId,
      proposalId: 'proposalId' in item ? item.proposalId : undefined,
      commitmentVersion: item.commitmentVersion,
      correlationId: item.correlationId,
    });
  }

  /**
   * Publishes outbox INSERTs from a stream batch in order. Stops at the first failure:
   * Lambda resumes from that record, so later versions are never sent ahead of it.
   */
  async publishStreamRecords(
    records: readonly DynamoDBRecord[],
  ): Promise<DynamoDBBatchResponse['batchItemFailures']> {
    for (const record of records) {
      const item = outboxItemFromStreamRecord(record);
      if (!item) continue;
      try {
        await this.publish(item);
      } catch {
        const sequenceNumber = record.dynamodb?.SequenceNumber;
        return sequenceNumber ? [{ itemIdentifier: sequenceNumber }] : [];
      }
    }
    return [];
  }

  /**
   * Recovery sweep for rows the stream consumer could not deliver (retries
   * exhausted, DLQ'd, or consumer disabled). Re-reads each row consistently so a
   * row published meanwhile is skipped.
   */
  async replayPending(input: { minAgeMs: number; limit: number }): Promise<ReplaySummary> {
    const createdBefore = new Date(this.now().getTime() - input.minAgeMs).toISOString();
    const pending = await this.repository.listPending({ createdBefore, limit: input.limit });
    const summary: ReplaySummary = { scanned: pending.length, published: 0, failed: 0 };
    for (const candidate of pending) {
      const current = await this.repository.getOutbox(candidate);
      if (!current || current.status !== OUTBOX_STATUS.PENDING) continue;
      try {
        await this.publish(current);
        summary.published += 1;
      } catch {
        summary.failed += 1;
      }
    }
    logger.info({ event: 'capacity_commitment_outbox_replayed', ...summary });
    return summary;
  }
}

let publisher: CapacityCommitmentOutboxPublisher;

export function getCapacityCommitmentOutboxPublisher() {
  if (!publisher) {
    publisher = new CapacityCommitmentOutboxPublisher();
  }
  return publisher;
}
