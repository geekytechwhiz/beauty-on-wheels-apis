import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import {
  PACKAGE_AVAILABILITY_STATUS,
  SUBSCRIPTION_COUNT_CLASSIFICATION,
  type GetPackageAvailabilityRequest,
  type GetPackageAvailabilityResponse,
  type PackageAvailabilityResult,
} from '@api-hub/event-platform';

import { env } from '../configs/env.config';

export class PackageAvailabilityUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackageAvailabilityUnavailableError';
  }
}

export interface PackageAvailabilitySource {
  /** Advisory only. Throws PackageAvailabilityUnavailableError on any transport or contract failure. */
  getAvailability(request: GetPackageAvailabilityRequest): Promise<GetPackageAvailabilityResponse>;
}

const STATUSES = new Set<string>(Object.values(PACKAGE_AVAILABILITY_STATUS));
const CLASSIFICATIONS = new Set<string>(Object.values(SUBSCRIPTION_COUNT_CLASSIFICATION));

/** Keeps only well-formed results; anything malformed is dropped and later reported as unknown. */
export function parsePackageAvailabilityResponse(payload: unknown, communityId: string): GetPackageAvailabilityResponse {
  const envelope = asRecord(payload);
  if (envelope.error || envelope.errorMessage) {
    throw new PackageAvailabilityUnavailableError('Availability Service rejected the request');
  }
  const body = asRecord(envelope.data ?? payload);
  if (body.communityId !== communityId || !Array.isArray(body.results)) {
    throw new PackageAvailabilityUnavailableError('Availability Service returned an invalid response');
  }
  const results: PackageAvailabilityResult[] = [];
  for (const raw of body.results) {
    const row = asRecord(raw);
    if (
      typeof row.packageId !== 'string' ||
      typeof row.visitWindowId !== 'string' ||
      typeof row.status !== 'string' ||
      !STATUSES.has(row.status) ||
      typeof row.countClassification !== 'string' ||
      !CLASSIFICATIONS.has(row.countClassification)
    ) {
      continue;
    }
    if (row.availableSubscriptions !== undefined && (!Number.isInteger(row.availableSubscriptions) || (row.availableSubscriptions as number) < 0)) {
      continue;
    }
    results.push(row as unknown as PackageAvailabilityResult);
  }
  if (body.salesEngine === undefined) return { communityId, results };
  // An unrecognised engine grants no sale permission.
  const salesEngine = body.salesEngine === 'legacy' || body.salesEngine === 'v2' ? body.salesEngine : 'closed';
  return { communityId, results, salesEngine };
}

export class LambdaPackageAvailabilitySource implements PackageAvailabilitySource {
  constructor(private readonly lambda: LambdaClient = new LambdaClient({})) {}

  async getAvailability(request: GetPackageAvailabilityRequest): Promise<GetPackageAvailabilityResponse> {
    const functionName = env.PACKAGE_AVAILABILITY_FUNCTION.trim();
    if (!functionName) {
      throw new PackageAvailabilityUnavailableError('Package availability is not configured');
    }
    const timeoutMs = Math.min(Math.max(Number(env.PACKAGE_AVAILABILITY_TIMEOUT_MS) || 2500, 200), 10000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let output;
    try {
      // Lambda invoke, not DynamoDB.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      output = await this.lambda.send(
        new InvokeCommand({
          FunctionName: functionName,
          InvocationType: 'RequestResponse',
          Payload: Buffer.from(JSON.stringify(request)),
        }),
        { abortSignal: controller.signal },
      );
    } catch (error) {
      throw new PackageAvailabilityUnavailableError(error instanceof Error ? error.message : 'Package availability could not be read');
    } finally {
      clearTimeout(timer);
    }
    if (output.FunctionError) {
      throw new PackageAvailabilityUnavailableError('Availability Service failed while evaluating packages');
    }
    const raw = output.Payload ? Buffer.from(output.Payload).toString('utf8') : '';
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new PackageAvailabilityUnavailableError('Availability Service returned unreadable availability');
    }
    return parsePackageAvailabilityResponse(parsed, request.communityId);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

let source: PackageAvailabilitySource | undefined;

export function getPackageAvailabilitySource(): PackageAvailabilitySource {
  source ??= new LambdaPackageAvailabilitySource();
  return source;
}
