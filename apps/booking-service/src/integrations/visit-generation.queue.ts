import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { createLogger } from '@api-hub/observability';

import type { VisitGenerationMessage } from '../types/plan-schedule.types';

const logger = createLogger({ service: 'visit-generation-queue', redactPII: true });

export interface VisitGenerationQueue {
  /** Returns how many messages could not be sent. Their plans become due again by themselves. */
  send(messages: VisitGenerationMessage[]): Promise<number>;
}

const BATCH = 10;

export class SqsVisitGenerationQueue implements VisitGenerationQueue {
  constructor(private readonly queueUrl: string, private readonly client: Pick<SQSClient, 'send'> = new SQSClient({})) {}

  async send(messages: VisitGenerationMessage[]): Promise<number> {
    let failed = 0;
    for (let i = 0; i < messages.length; i += BATCH) {
      const batch = messages.slice(i, i + BATCH);
      try {
        // SQS send, not a DynamoDB call.
        // eslint-disable-next-line mvrx/no-direct-dynamodb
        const result = await this.client.send(new SendMessageBatchCommand({
          QueueUrl: this.queueUrl,
          Entries: batch.map((message, index) => ({ Id: String(index), MessageBody: JSON.stringify(message) })),
        }));
        failed += result.Failed?.length ?? 0;
      } catch (error) {
        failed += batch.length;
        logger.error({ event: 'visit_generation_send_failed', messages: batch.length, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return failed;
  }
}
