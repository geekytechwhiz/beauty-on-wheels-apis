import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { VendorCommitmentSupplySchema, type VendorCommitmentSupply } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { BaseError } from '@api-hub/utils';
import { z } from 'zod';

import { capacityInventoryConfig } from '../config';
import { CAPACITY_METRIC, recordCapacityMetric } from '../services/capacity-metrics';

const logger = createLogger({ service: 'availability-vendor-supply-client', redactPII: true });

export type VendorSupplyQuery =
  | { commitmentId: string; commitmentVersion?: number }
  | { capacityPoolId: string }
  | { vendorId: string };

export interface VendorSupplyEntry {
  commitmentId: string;
  schemaVersion: number;
  /** Null for legacy (quantity-based) commitments that have no crew-minute supply. */
  supply: VendorCommitmentSupply | null;
}

/** Vendor Service could not answer (timeout, throttling, 5xx); retry later. */
export class VendorSupplyUnavailableError extends BaseError {
  constructor(message: string) {
    super(message, 503, 'VENDOR_SUPPLY_UNAVAILABLE', undefined, { retryable: true });
    this.name = 'VendorSupplyUnavailableError';
  }
}

/** Vendor Service answered with something that violates the contract; retrying will not help. */
export class VendorSupplyContractError extends BaseError {
  constructor(message: string) {
    super(message, 502, 'VENDOR_SUPPLY_CONTRACT_VIOLATION', undefined, { retryable: false });
    this.name = 'VendorSupplyContractError';
  }
}

const EntrySchema = z
  .object({
    commitmentId: z.string().min(1),
    schemaVersion: z.number().int(),
    supply: VendorCommitmentSupplySchema.nullable(),
  })
  .passthrough();

const ResponseSchema = z.union([
  z.object({ data: z.object({ items: z.array(EntrySchema) }) }),
  z.object({ error: z.object({ code: z.string(), message: z.string(), statusCode: z.number() }) }),
]);

export interface VendorSupplyClient {
  /** Empty when Vendor has no matching commitment (or version): "missing" is not a failure. */
  read(query: VendorSupplyQuery, correlationId?: string): Promise<VendorSupplyEntry[]>;
}

export interface LambdaInvoker {
  invoke(functionName: string, payload: unknown, timeoutMs: number): Promise<{ functionError?: string; payload: string }>;
}

export class SdkLambdaInvoker implements LambdaInvoker {
  constructor(private readonly client = new LambdaClient({ maxAttempts: 1 })) {}

  async invoke(functionName: string, payload: unknown, timeoutMs: number) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // Lambda invoke of another service's internal API, not a DynamoDB call.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      const output = await this.client.send(
        new InvokeCommand({
          FunctionName: functionName,
          InvocationType: 'RequestResponse',
          Payload: Buffer.from(JSON.stringify(payload)),
        }),
        { abortSignal: controller.signal },
      );
      return {
        functionError: output.FunctionError,
        payload: output.Payload ? Buffer.from(output.Payload).toString('utf8') : '',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Typed client for Vendor Service `getCapacityCommitmentSupply` (IAM-invoked
 * Lambda). Availability never reads the Vendor table. Upstream failures are
 * retried with backoff and then surface as {@link VendorSupplyUnavailableError};
 * contract violations surface as {@link VendorSupplyContractError}.
 */
export class LambdaVendorSupplyClient implements VendorSupplyClient {
  constructor(
    private readonly invoker: LambdaInvoker = new SdkLambdaInvoker(),
    private readonly options = {
      functionName: capacityInventoryConfig().vendorSupplyFunctionName,
      timeoutMs: capacityInventoryConfig().vendorSupplyTimeoutMs,
      maxAttempts: capacityInventoryConfig().vendorSupplyMaxAttempts,
      backoffMs: 200,
    },
  ) {}

  async read(query: VendorSupplyQuery, correlationId?: string): Promise<VendorSupplyEntry[]> {
    if (!this.options.functionName.trim()) {
      throw new VendorSupplyUnavailableError('Vendor capacity supply function is not configured');
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.options.maxAttempts; attempt += 1) {
      try {
        return await this.readOnce(query, correlationId);
      } catch (error) {
        lastError = error;
        if (error instanceof VendorSupplyContractError) throw error;
        logger.warn({
          event: 'vendor_supply_read_failed',
          attempt,
          correlationId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (attempt < this.options.maxAttempts) await sleep(this.options.backoffMs * 2 ** (attempt - 1));
      }
    }
    recordCapacityMetric(CAPACITY_METRIC.VENDOR_SUPPLY_FAILURE);
    if (lastError instanceof VendorSupplyUnavailableError) throw lastError;
    throw new VendorSupplyUnavailableError(
      lastError instanceof Error ? `Vendor supply read failed: ${lastError.message}` : 'Vendor supply read failed',
    );
  }

  private async readOnce(query: VendorSupplyQuery, correlationId?: string): Promise<VendorSupplyEntry[]> {
    let output: { functionError?: string; payload: string };
    try {
      output = await this.invoker.invoke(
        this.options.functionName,
        { ...query, ...(correlationId ? { correlationId } : {}) },
        this.options.timeoutMs,
      );
    } catch (error) {
      throw new VendorSupplyUnavailableError(
        error instanceof Error && error.name === 'AbortError'
          ? `Vendor supply read timed out after ${this.options.timeoutMs}ms`
          : error instanceof Error
            ? error.message
            : 'Vendor supply invoke failed',
      );
    }
    if (output.functionError) {
      throw new VendorSupplyUnavailableError(`Vendor supply function error: ${output.functionError}`);
    }
    let parsedJson: unknown;
    try {
      parsedJson = output.payload ? JSON.parse(output.payload) : undefined;
    } catch {
      throw new VendorSupplyContractError('Vendor supply response is not JSON');
    }
    const parsed = ResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new VendorSupplyContractError('Vendor supply response violates the contract');
    }
    if ('error' in parsed.data) {
      const { code, message, statusCode } = parsed.data.error;
      if (statusCode >= 500 || code === 'DEPENDENCY_UNAVAILABLE') {
        throw new VendorSupplyUnavailableError(`Vendor supply unavailable: ${message}`);
      }
      throw new VendorSupplyContractError(`Vendor rejected supply query (${code}): ${message}`);
    }
    const entries = parsed.data.data.items.map((item) => ({
      commitmentId: item.commitmentId,
      schemaVersion: item.schemaVersion,
      supply: item.supply,
    }));
    if ('commitmentId' in query && entries.some((entry) => entry.commitmentId !== query.commitmentId)) {
      throw new VendorSupplyContractError('Vendor supply response contains an unrequested commitment');
    }
    if (
      'commitmentId' in query &&
      query.commitmentVersion !== undefined &&
      entries.some((entry) => entry.supply && entry.supply.commitmentVersion !== query.commitmentVersion)
    ) {
      throw new VendorSupplyContractError('Vendor supply response has the wrong commitment version');
    }
    if ('capacityPoolId' in query && entries.some((entry) => entry.supply && entry.supply.capacityPoolId !== query.capacityPoolId)) {
      throw new VendorSupplyContractError('Vendor supply response contains a commitment from another pool');
    }
    return entries;
  }
}

let client: VendorSupplyClient | undefined;

export function getVendorSupplyClient(): VendorSupplyClient {
  client ??= new LambdaVendorSupplyClient();
  return client;
}
