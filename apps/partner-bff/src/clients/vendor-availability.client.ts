import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { BaseError } from '@api-hub/utils';

export interface VendorAvailabilityQuery {
  vendorId: string;
  capacityPoolId?: string;
  fromDate?: string;
  toDate?: string;
}

/** Availability's vendor-scoped view; passed through without reinterpretation. */
export interface VendorPackageAvailabilityView {
  vendorId: string;
  pools: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface VendorAvailabilitySource {
  getVendorPackageAvailability(query: VendorAvailabilityQuery): Promise<VendorPackageAvailabilityView>;
}

const DOWNSTREAM_STATUS: Record<string, { statusCode: number; code: string }> = {
  VALIDATION_ERROR: { statusCode: 400, code: 'VALIDATION_ERROR' },
  UNAUTHORIZED_CALLER: { statusCode: 403, code: 'FORBIDDEN' },
};

/** IAM-invoked Availability Lambda; the caller's JWT is never forwarded. */
export class LambdaVendorAvailabilitySource implements VendorAvailabilitySource {
  constructor(
    private readonly lambda: LambdaClient = new LambdaClient({}),
    private readonly functionName: string = process.env.VENDOR_PACKAGE_AVAILABILITY_FUNCTION ?? '',
    private readonly timeoutMs: number = Number(process.env.VENDOR_PACKAGE_AVAILABILITY_TIMEOUT_MS) || 5000,
  ) {}

  async getVendorPackageAvailability(query: VendorAvailabilityQuery): Promise<VendorPackageAvailabilityView> {
    if (!this.functionName.trim()) throw unavailable('Vendor availability is not configured');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(Math.max(this.timeoutMs, 200), 15000));
    let output;
    try {
      // Lambda invoke, not DynamoDB.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      output = await this.lambda.send(
        new InvokeCommand({
          FunctionName: this.functionName.trim(),
          InvocationType: 'RequestResponse',
          Payload: Buffer.from(JSON.stringify(query)),
        }),
        { abortSignal: controller.signal },
      );
    } catch {
      throw unavailable('Vendor availability could not be read');
    } finally {
      clearTimeout(timer);
    }
    if (output.FunctionError) throw unavailable('Availability Service failed');
    return parseVendorAvailability(output.Payload ? Buffer.from(output.Payload).toString('utf8') : '', query.vendorId);
  }
}

export function parseVendorAvailability(raw: string, vendorId: string): VendorPackageAvailabilityView {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unavailable('Availability Service returned an unreadable response');
  }
  const envelope = (parsed && typeof parsed === 'object' ? parsed : {}) as { data?: unknown; error?: { code?: unknown; message?: unknown } };
  if (envelope.error) {
    const mapped = DOWNSTREAM_STATUS[String(envelope.error.code)];
    if (mapped) {
      throw new BaseError(typeof envelope.error.message === 'string' ? envelope.error.message : 'Request rejected', mapped.statusCode, mapped.code);
    }
    throw unavailable('Availability Service rejected the request');
  }
  const data = envelope.data as VendorPackageAvailabilityView | undefined;
  if (!data || data.vendorId !== vendorId || !Array.isArray(data.pools)) {
    throw unavailable('Availability Service returned an invalid response');
  }
  return data;
}

function unavailable(message: string): BaseError {
  return new BaseError(message, 502, 'DEPENDENCY_UNAVAILABLE', undefined, { retryable: true });
}
