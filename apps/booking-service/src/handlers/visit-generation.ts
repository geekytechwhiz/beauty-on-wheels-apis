import { createLogger } from '@api-hub/observability';
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { z } from 'zod';

import { CHECKOUT_METRIC, recordCheckoutMetric } from '../services/checkout-metrics';
import { getVisitGenerationService, type GenerationResult } from '../services/visit-generation.service';
import { VISIT_GENERATION_MESSAGE_VERSION } from '../types/plan-schedule.types';

const logger = createLogger({ service: 'visit-generation-worker', redactPII: true });

const PARALLEL = 5;

const MessageSchema = z.object({
  schemaVersion: z.literal(VISIT_GENERATION_MESSAGE_VERSION),
  planId: z.string().min(1),
  dueAt: z.iso.datetime(),
  correlationId: z.string().min(1),
});

const RepairSchema = z.object({ planId: z.string().min(1) }).strict();

/**
 * Writes the visits of the plans in the batch.
 *
 * A plan that fails keeps its own retry time on its schedule, with growing pauses and an operational
 * exception, so its message is done with. Only a message that cannot be read, or a worker that died,
 * goes back to the queue and in the end to the dead-letter queue.
 *
 * Invoked directly with `{ planId }` (IAM only, no route) it repairs one plan and returns the result.
 */
export const generatePlanVisits = async (event: SQSEvent | { planId: string }): Promise<SQSBatchResponse | GenerationResult> => {
  if (!('Records' in event)) return getVisitGenerationService().run(RepairSchema.parse(event).planId);
  const failures: SQSBatchResponse['batchItemFailures'] = [];
  for (let i = 0; i < event.Records.length; i += PARALLEL) {
    const results = await Promise.all(event.Records.slice(i, i + PARALLEL).map(handleRecord));
    failures.push(...results.filter((id): id is string => id !== null).map((itemIdentifier) => ({ itemIdentifier })));
  }
  return { batchItemFailures: failures };
};

async function handleRecord(record: SQSRecord): Promise<string | null> {
  const message = parse(record.body);
  if (!message) {
    logger.error({ event: 'visit_generation_message_invalid', messageId: record.messageId });
    return record.messageId;
  }
  const lagMinutes = Math.max(0, Math.round((Date.now() - Date.parse(message.dueAt)) / 60_000));
  recordCheckoutMetric(CHECKOUT_METRIC.GENERATION_LAG_MINUTES, lagMinutes);
  const result = await getVisitGenerationService().runQuietly(message.planId);
  logger.info({ event: 'visit_generation_message_done', planId: message.planId, correlationId: message.correlationId, lagMinutes, status: result?.status ?? 'failed' });
  return null;
}

function parse(body: string): z.infer<typeof MessageSchema> | null {
  try {
    const result = MessageSchema.safeParse(JSON.parse(body));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
