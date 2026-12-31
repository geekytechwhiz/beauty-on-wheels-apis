import { createLogger } from '@api-hub/observability';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { z } from 'zod';

import { env } from '../configs/env.config';
import { COMPLETION_CHECK } from '../domain/constants';
import { REVIEW_ERROR, ReviewError } from '../domain/errors';
import type { VisitFacts } from '../domain/models';

const logger = createLogger({ service: 'booking-visits-client', redactPII: true });
const TIMEOUT_MS = 4_000;

const id = z.string().min(1);
const VisitFactsSchema = z.object({
  visitId: id,
  planId: id,
  customerId: id,
  vendorId: id,
  packageId: id,
  offeringId: id,
  serviceId: id,
  serviceName: id,
  categoryId: id.optional(),
  communityId: id.optional(),
  vehicleId: id,
  vehicleLabel: z.string(),
  visitWindowId: id.optional(),
  visitWindowLabel: id.optional(),
  serviceLocalDate: id.optional(),
  serviceTimezone: id,
  status: id,
  completedAt: id.optional(),
  /** Booking spells these PENDING_REVIEW, APPROVED and REJECTED. An unknown value is refused. */
  validationStatus: z.enum(['PENDING_REVIEW', 'APPROVED', 'REJECTED']).transform((value) => COMPLETION_CHECK[value]).optional(),
  paid: z.boolean(),
  crewId: id.optional(),
  actualStaffIds: z.array(id),
  bookingReviewId: id.optional(),
  sourceVersion: z.number().int().positive(),
});

const AnswerSchema = z.union([
  z.object({ data: VisitFactsSchema }),
  z.object({ error: z.object({ code: z.string(), statusCode: z.number() }) }),
]);

export interface VisitAuthority {
  /** Null when Booking has no such visit in this plan. Throws when Booking cannot answer. */
  getVisit(planId: string, visitId: string): Promise<VisitFacts | null>;
}

export type Invoke = (functionName: string, payload: string) => Promise<{ functionError?: string; payload: string }>;

let lambda: LambdaClient | undefined;

const invokeLambda: Invoke = async (functionName, payload) => {
  lambda ??= new LambdaClient({ maxAttempts: 2 });
  // eslint-disable-next-line mvrx/no-direct-dynamodb -- a Lambda invoke, not DynamoDB
  const output = await lambda.send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(payload) }), {
    abortSignal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { functionError: output.FunctionError, payload: Buffer.from(output.Payload ?? []).toString('utf8') };
};

/** Booking decides whether a visit was completed and paid. Without its answer nothing is accepted. */
export class BookingVisitsClient implements VisitAuthority {
  constructor(private readonly invoke: Invoke = invokeLambda) {}

  async getVisit(planId: string, visitId: string): Promise<VisitFacts | null> {
    const functionName = env.BOOKING_VISIT_SNAPSHOT_FUNCTION;
    if (!functionName) throw this.unavailable('notConfigured');

    let answer: z.infer<typeof AnswerSchema>;
    try {
      const output = await this.invoke(functionName, JSON.stringify({ planId, visitId }));
      if (output.functionError) throw new Error(output.functionError);
      answer = AnswerSchema.parse(JSON.parse(output.payload));
    } catch (error) {
      throw this.unavailable(error instanceof Error ? error.name : 'unknown');
    }
    if ('error' in answer) {
      if (answer.error.statusCode === 404) return null;
      throw this.unavailable(answer.error.code);
    }
    // An answer about another visit would attach a review to the wrong work.
    if (answer.data.visitId !== visitId || answer.data.planId !== planId) throw this.unavailable('visitMismatch');
    return answer.data;
  }

  private unavailable(reason: string): ReviewError {
    logger.warn({ event: 'booking_visit_snapshot_unavailable', reason });
    return new ReviewError(REVIEW_ERROR.SOURCE_UNAVAILABLE, 'Visit details are not available right now. Please try again.');
  }
}
