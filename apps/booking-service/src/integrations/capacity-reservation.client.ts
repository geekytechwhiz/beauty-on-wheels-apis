import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type {
  CapacityConfirmRequest,
  CapacityHoldRequest,
  CapacityInternalError,
  CapacityManifestWithLines,
  CapacityPrepareRequest,
  CapacityReleaseRequest,
  CapacityRenewalConfirmRequest,
  CapacityRenewalReleaseRequest,
  CapacityReservation,
  CapacityReservationAllocation,
  CapacityManifest,
  CapacityEngineRoute,
} from '@api-hub/event-platform';

import { capacityV2Config, type CapacityV2Config } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';

/** Availability answered with a structured rejection; the operation did not apply. */
export class CapacityReservationRejectedError extends BookingError {
  constructor(readonly rejection: CapacityInternalError) {
    super(
      rejection.code,
      rejection.message,
      rejection.statusCode >= 500 ? 503 : rejection.statusCode,
      undefined,
      rejection.retryable ?? rejection.statusCode >= 500,
    );
    this.name = 'CapacityReservationRejectedError';
  }
}

/**
 * The call may or may not have applied (timeout, throttling, crashed invocation).
 * Callers must re-read state (by payment attempt) before deciding anything.
 */
export class CapacityOutcomeUnknownError extends BookingError {
  constructor(operation: string) {
    super('CAPACITY_OUTCOME_UNKNOWN', `Capacity ${operation} outcome is unknown; it will be reconciled`, 503, undefined, true);
    this.name = 'CapacityOutcomeUnknownError';
  }
}

export interface CapacityReservationGateway {
  prepare(input: CapacityPrepareRequest): Promise<CapacityManifest>;
  getManifest(manifestId: string): Promise<CapacityManifestWithLines>;
  hold(input: CapacityHoldRequest): Promise<CapacityReservation>;
  confirm(input: CapacityConfirmRequest): Promise<CapacityReservation>;
  release(input: CapacityReleaseRequest): Promise<CapacityReservation>;
  getReservation(reservationId: string): Promise<CapacityReservation>;
  /** Null when Availability has no reservation for the attempt. */
  findByPaymentAttempt(paymentAttemptId: string): Promise<CapacityReservation | null>;
  listAllocations(reservationId: string): Promise<CapacityReservationAllocation[]>;
  confirmRenewalCycle(input: CapacityRenewalConfirmRequest): Promise<CapacityReservation>;
  releaseRenewalCycles(input: CapacityRenewalReleaseRequest): Promise<CapacityReservation>;
  /** Phase 6 activation routing for a community's new sales. */
  resolveEngine(input: { communityId: string; vendorId?: string }): Promise<CapacityEngineRoute>;
}

type FunctionKey = keyof CapacityV2Config['functions'];

/** IAM-invoked client for Availability's sold-capacity engine. Never reads Availability's table. */
export class LambdaCapacityReservationGateway implements CapacityReservationGateway {
  constructor(
    private readonly lambda: Pick<LambdaClient, 'send'> = new LambdaClient({ maxAttempts: 1 }),
    private readonly config: () => CapacityV2Config = capacityV2Config,
  ) {}

  prepare(input: CapacityPrepareRequest) {
    return this.call<CapacityManifest>('prepare', input);
  }

  resolveEngine(input: { communityId: string; vendorId?: string }) {
    return this.call<CapacityEngineRoute>('resolveEngine', input);
  }

  getManifest(manifestId: string) {
    return this.call<CapacityManifestWithLines>('getManifest', { manifestId });
  }

  hold(input: CapacityHoldRequest) {
    return this.call<CapacityReservation>('hold', input);
  }

  confirm(input: CapacityConfirmRequest) {
    return this.call<CapacityReservation>('confirm', input);
  }

  release(input: CapacityReleaseRequest) {
    return this.call<CapacityReservation>('release', input);
  }

  getReservation(reservationId: string) {
    return this.call<CapacityReservation>('getReservation', { reservationId });
  }

  async findByPaymentAttempt(paymentAttemptId: string): Promise<CapacityReservation | null> {
    try {
      return await this.call<CapacityReservation>('getReservation', { paymentAttemptId });
    } catch (error) {
      if (error instanceof CapacityReservationRejectedError && error.rejection.code === 'RESERVATION_NOT_FOUND') return null;
      throw error;
    }
  }

  listAllocations(reservationId: string) {
    return this.call<CapacityReservationAllocation[]>('listAllocations', { reservationId });
  }

  confirmRenewalCycle(input: CapacityRenewalConfirmRequest) {
    return this.call<CapacityReservation>('confirmRenewalCycle', input);
  }

  releaseRenewalCycles(input: CapacityRenewalReleaseRequest) {
    return this.call<CapacityReservation>('releaseRenewalCycles', input);
  }

  private async call<T>(key: FunctionKey, payload: object): Promise<T> {
    const config = this.config();
    const functionName = config.functions[key];
    if (!functionName) {
      throw new BookingError('DEPENDENCY_MISCONFIGURED', `Availability ${key} function is not configured`, 500, undefined, false);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.invokeTimeoutMs);
    let output;
    try {
      // Lambda invoke of Availability's internal API, not a DynamoDB call.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      output = await this.lambda.send(
        new InvokeCommand({ FunctionName: functionName, InvocationType: 'RequestResponse', Payload: Buffer.from(JSON.stringify(payload)) }),
        { abortSignal: controller.signal },
      );
    } catch (error) {
      const name = (error as { name?: string })?.name ?? '';
      if (name === 'ResourceNotFoundException' || name === 'AccessDeniedException') {
        throw new BookingError('DEPENDENCY_MISCONFIGURED', `Availability ${key} cannot be invoked (${name})`, 500, undefined, false);
      }
      throw new CapacityOutcomeUnknownError(key);
    } finally {
      clearTimeout(timer);
    }
    if (output.FunctionError) throw new CapacityOutcomeUnknownError(key);
    let decoded: { data?: T; error?: CapacityInternalError };
    try {
      decoded = output.Payload ? JSON.parse(Buffer.from(output.Payload).toString('utf8')) : {};
    } catch {
      throw new CapacityOutcomeUnknownError(key);
    }
    if (decoded.error) throw new CapacityReservationRejectedError(decoded.error);
    if (decoded.data === undefined) throw new CapacityOutcomeUnknownError(key);
    return decoded.data;
  }
}

let gateway: CapacityReservationGateway | undefined;

export function getCapacityReservationGateway(): CapacityReservationGateway {
  gateway ??= new LambdaCapacityReservationGateway();
  return gateway;
}

export function setCapacityReservationGatewayForTests(next: CapacityReservationGateway | undefined): void {
  gateway = next;
}
