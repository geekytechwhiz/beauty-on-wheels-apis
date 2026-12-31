import { createLogger } from '@api-hub/observability';
import type { DynamoDBBatchResponse, DynamoDBRecord } from 'aws-lambda';

import { sendOutboxEvent, type OutboxRecord } from '../events/outbox-events';
import { OutboxRepository, outboxFromStream } from '../repositories/outbox.repository';

const logger = createLogger({ service: 'review-outbox', redactPII: true });

const SWEEP_MIN_AGE_MS = 2 * 60 * 1000;
const SWEEP_LIMIT_PER_SHARD = 50;

/** At least once: a crash between send and mark sends the same event id again. */
export class OutboxService {
  constructor(
    private readonly outbox: OutboxRepository = new OutboxRepository(),
    private readonly dispatch: (record: OutboxRecord) => Promise<void> = sendOutboxEvent,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Stops at the first failure; Lambda resumes from that record. */
  async publishStream(records: readonly DynamoDBRecord[]): Promise<DynamoDBBatchResponse> {
    for (const record of records) {
      const event = outboxFromStream(record);
      if (!event) continue;
      try {
        await this.publish(event);
      } catch {
        const itemIdentifier = record.dynamodb?.SequenceNumber;
        if (!itemIdentifier) throw new Error('Stream record has no sequence number');
        return { batchItemFailures: [{ itemIdentifier }] };
      }
    }
    return { batchItemFailures: [] };
  }

  /** Publishes what the stream could not. Throws when something is still stuck, so the alarm fires. */
  async sweep(): Promise<{ published: number; failed: number }> {
    const createdBefore = new Date(this.clock().getTime() - SWEEP_MIN_AGE_MS).toISOString();
    const result = { published: 0, failed: 0 };
    for (const eventId of await this.outbox.listPending({ createdBefore, limitPerShard: SWEEP_LIMIT_PER_SHARD })) {
      // The index can lag; the row itself says whether the event is still due.
      const event = await this.outbox.getPending(eventId);
      if (!event) continue;
      try {
        await this.publish(event);
        result.published += 1;
      } catch {
        result.failed += 1;
      }
    }
    if (result.failed > 0) throw new Error(`${result.failed} review events could not be published`);
    return result;
  }

  private async publish(event: OutboxRecord): Promise<void> {
    const context = { eventId: event.eventId, eventType: event.eventType, correlationId: event.correlationId };
    try {
      await this.dispatch(event);
    } catch (error) {
      logger.error({ event: 'review_event_publish_failed', ...context, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    await this.outbox.markPublished(event.eventId, this.clock());
    logger.info({ event: 'review_event_published', ...context });
  }
}
