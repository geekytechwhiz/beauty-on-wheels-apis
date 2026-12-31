import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';

import { env } from '../configs/env.config';

const SQS_BATCH_SIZE = 10;

export interface DispatchQueue {
  /** Returns the ids the queue accepted. */
  enqueue(notificationIds: string[]): Promise<string[]>;
}

/** Carries ids only. The worker loads content and re-checks everything when it runs. */
export class SqsDispatchQueue implements DispatchQueue {
  constructor(private readonly client: Pick<SQSClient, 'send'> = new SQSClient({})) {}

  async enqueue(notificationIds: string[]): Promise<string[]> {
    if (!env.DISPATCH_QUEUE_URL) throw new Error('DISPATCH_QUEUE_URL is not configured');
    const accepted: string[] = [];
    for (let start = 0; start < notificationIds.length; start += SQS_BATCH_SIZE) {
      const batch = notificationIds.slice(start, start + SQS_BATCH_SIZE);
      // SQS send, not a DynamoDB call.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      const result = await this.client.send(
        new SendMessageBatchCommand({
          QueueUrl: env.DISPATCH_QUEUE_URL,
          Entries: batch.map((notificationId, index) => ({
            Id: String(index),
            MessageBody: JSON.stringify({ notificationId }),
          })),
        }),
      );
      accepted.push(...(result.Successful ?? []).map((entry) => batch[Number(entry.Id)]));
    }
    return accepted;
  }
}
