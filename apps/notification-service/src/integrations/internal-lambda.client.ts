import { createLogger } from '@api-hub/observability';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { z } from 'zod';

import { env } from '../configs/env.config';
import { DependencyUnavailableError } from './internal-http.client';

const logger = createLogger({ service: 'notification-internal-lambda-client', redactPII: true });
const TIMEOUT_MS = 10_000;
/** Far above one day of the pilot. Stops a paging fault from running without end. */
const MAX_PAGES = 500;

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

async function callLambda<T>(
  dependency: string,
  functionName: string,
  input: unknown,
  schema: z.ZodType<T>,
  invoke: Invoke,
): Promise<T> {
  const fail = (reason: string): never => {
    logger.warn({ event: 'internal_dependency_failed', dependency, reason });
    throw new DependencyUnavailableError(dependency);
  };
  if (!functionName) return fail('notConfigured');
  let answer: unknown;
  try {
    const output = await invoke(functionName, JSON.stringify(input));
    if (output.functionError) return fail(output.functionError);
    answer = JSON.parse(output.payload);
  } catch (error) {
    if (error instanceof DependencyUnavailableError) throw error;
    return fail(error instanceof Error ? error.name : 'unknown');
  }
  const parsed = z.object({ data: schema }).safeParse(answer);
  return parsed.success ? (parsed.data.data as T) : fail('invalidResponse');
}

const id = z.string().min(1);
const AgendaVisitSchema = z.object({
  visitId: id,
  planId: id,
  customerId: id,
  vendorId: id,
  communityId: id.optional(),
  crewId: id.optional(),
  /** People the visit needs at the same time. */
  requiredWorkers: z.number().int().positive(),
  windowId: id.optional(),
  /** Local HH:mm. Absent when the plan has no confirmed clock window. */
  windowStart: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  timezone: id.optional(),
});
export type AgendaVisit = z.infer<typeof AgendaVisitSchema>;

/** Paid, scheduled visits of one date, from Booking's date index. */
export class VisitAgendaClient {
  constructor(private readonly invoke: Invoke = invokeLambda) {}

  async list(date: string, vendorId?: string): Promise<AgendaVisit[]> {
    const visits: AgendaVisit[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer = await callLambda(
        'Visit agenda',
        env.BOOKING_VISIT_AGENDA_FUNCTION,
        { date, ...(vendorId ? { vendorId } : {}), ...(cursor ? { cursor } : {}) },
        z.object({ visits: z.array(AgendaVisitSchema), nextCursor: id.optional() }),
        this.invoke,
      );
      visits.push(...answer.visits);
      cursor = answer.nextCursor;
      if (!cursor) return visits;
    }
    throw new DependencyUnavailableError('Visit agenda');
  }
}

const StaffDaySchema = z.object({
  vendorId: id,
  /** False when the crew roster could not be read; the answer is then incomplete. */
  rosterAvailable: z.boolean(),
  days: z.array(
    z.object({
      date: id,
      staff: z.array(
        z.object({ staffId: id, status: z.enum(['available', 'unavailable', 'notConfirmed']), crewIds: z.array(id) }),
      ),
    }),
  ),
});
export type StaffDay = z.infer<typeof StaffDaySchema>['days'][number]['staff'][number];

export class StaffAvailabilityClient {
  constructor(private readonly invoke: Invoke = invokeLambda) {}

  /** Active crew members and what each declared for the date. */
  async list(vendorId: string, date: string): Promise<StaffDay[]> {
    const answer = await callLambda(
      'Staff availability',
      env.STAFF_AVAILABILITY_FUNCTION,
      { vendorId, fromDate: date, toDate: date },
      StaffDaySchema,
      this.invoke,
    );
    const day = answer.days.find((item) => item.date === date);
    if (answer.vendorId !== vendorId || !answer.rosterAvailable || !day) throw new DependencyUnavailableError('Staff availability');
    return day.staff;
  }
}
