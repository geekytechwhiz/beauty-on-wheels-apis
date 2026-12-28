import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { BaseError } from '@api-hub/utils';

export type ReadinessStatus = 'ready' | 'attention' | 'notReady' | 'notConfigured';

export interface ReadinessTotals {
  sellableMinutes: number;
  heldMinutes: number;
  soldMinutes: number;
  renewalReservedMinutes: number;
  availableMinutes: number;
  deficitMinutes: number;
  salesBlockedMinutes: number;
  supplyConflictMinutes: number;
  pendingMigrationMinutes: number;
  overcommittedBuckets: number;
}

export interface VendorCapacityReadiness {
  vendorId: string;
  status: ReadinessStatus;
  reasonCodes: string[];
  pools: Array<{
    capacityPoolId: string;
    communityId: string;
    crewIds: string[];
    inventoryMode: string;
    generationStatus: string;
    consistent: boolean;
    coverageFrom?: string;
    coverageThrough?: string;
    obligationCoverage: string;
    range: { fromDate: string; toDate: string };
    readiness: {
      status: ReadinessStatus;
      reasonCodes: string[];
      totals: ReadinessTotals;
      openConflicts: { count: number; truncated: boolean };
    };
  }>;
  truncated: boolean;
}

export interface CapacityFigures {
  productiveMinutes: number;
  bufferMinutes: number;
  sellableMinutes: number;
  heldMinutes: number;
  soldMinutes: number;
  renewalReservedMinutes: number;
  availableMinutes: number;
  blockedMinutes: number;
  deficitMinutes: number;
  utilizationPercent: number | null;
}

export interface VendorCapacityOverview {
  vendorId: string;
  communityId?: string;
  fromDate: string;
  toDate: string;
  totals: CapacityFigures;
  dates: Array<CapacityFigures & { date: string; state: string; workers: number }>;
  pools: Array<{
    capacityPoolId: string;
    communityId: string;
    generationStatus: string;
    workforceBased: boolean;
    teamIds: string[];
    totals: CapacityFigures;
    openShortages: number;
    openConflicts: number;
    commitments: Array<{
      commitmentId: string;
      status: string;
      salesBlocked: boolean;
      offeringIds: string[];
      effectiveFrom: string;
      effectiveTo: string | null;
      maxVisitsPerDay: number | null;
      usedVisits: number;
    }>;
  }>;
  truncated: boolean;
  issues: Array<{
    conflictId: string;
    capacityPoolId: string;
    communityId: string;
    kind: string;
    status: string;
    date?: string;
    commitmentId?: string;
    details: Record<string, string | number | boolean>;
    detectedAt: string;
  }>;
  issuesTruncated: boolean;
}

export type StaffDayStatus = 'available' | 'unavailable' | 'notConfirmed';

export interface VendorStaffAvailability {
  vendorId: string;
  fromDate: string;
  toDate: string;
  rosterAvailable: boolean;
  days: Array<{
    date: string;
    summary: { available: number; unavailable: number; notConfirmed: number | null };
    staff: Array<{
      staffId: string;
      date: string;
      status: StaffDayStatus;
      reason?: string;
      name?: string;
      crewIds: string[];
      onActiveCrew: boolean;
      revision?: number;
      updatedAt?: string;
    }>;
  }>;
}

export interface AvailabilityInternalClient {
  getVendorCapacityOverview(query: { vendorId: string; fromDate?: string; toDate?: string; communityId?: string }): Promise<VendorCapacityOverview>;
  getVendorCapacityReadiness(query: { vendorId: string; fromDate?: string; toDate?: string; communityId?: string }): Promise<VendorCapacityReadiness>;
  getVendorStaffAvailability(query: { vendorId: string; fromDate: string; toDate: string }): Promise<VendorStaffAvailability>;
}

/** IAM-invoked Availability internals. The vendorId sent is always the authorized actor's. */
export class LambdaAvailabilityInternalClient implements AvailabilityInternalClient {
  constructor(
    private readonly lambda: LambdaClient = new LambdaClient({}),
    private readonly functions: { readiness: string; staffAvailability: string; overview: string } = {
      readiness: process.env.AVAILABILITY_CAPACITY_READINESS_FUNCTION ?? '',
      staffAvailability: process.env.AVAILABILITY_STAFF_AVAILABILITY_FUNCTION ?? '',
      overview: process.env.AVAILABILITY_CAPACITY_OVERVIEW_FUNCTION ?? '',
    },
    private readonly timeoutMs: number = Number(process.env.AVAILABILITY_INTERNAL_TIMEOUT_MS) || 4000,
  ) {}

  async getVendorCapacityReadiness(query: { vendorId: string; fromDate?: string; toDate?: string; communityId?: string }): Promise<VendorCapacityReadiness> {
    const data = await this.invoke(this.functions.readiness, query) as VendorCapacityReadiness;
    if (data?.vendorId !== query.vendorId || !Array.isArray(data.pools) || typeof data.status !== 'string') {
      throw unavailable('Availability Service returned invalid readiness');
    }
    return data;
  }

  async getVendorCapacityOverview(query: { vendorId: string; fromDate?: string; toDate?: string; communityId?: string }): Promise<VendorCapacityOverview> {
    const data = await this.invoke(this.functions.overview, query) as VendorCapacityOverview;
    if (data?.vendorId !== query.vendorId || !Array.isArray(data.pools) || !Array.isArray(data.dates) || !Array.isArray(data.issues)) {
      throw unavailable('Availability Service returned an invalid capacity overview');
    }
    return data;
  }

  async getVendorStaffAvailability(query: { vendorId: string; fromDate: string; toDate: string }): Promise<VendorStaffAvailability> {
    const data = await this.invoke(this.functions.staffAvailability, query) as VendorStaffAvailability;
    if (data?.vendorId !== query.vendorId || !Array.isArray(data.days) || typeof data.rosterAvailable !== 'boolean') {
      throw unavailable('Availability Service returned invalid staff availability');
    }
    return data;
  }

  private async invoke(functionName: string, payload: unknown): Promise<unknown> {
    if (!functionName.trim()) throw unavailable('Availability internal function is not configured');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(Math.max(this.timeoutMs, 200), 15000));
    let output;
    try {
      // Lambda invoke, not DynamoDB.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      output = await this.lambda.send(
        new InvokeCommand({
          FunctionName: functionName.trim(),
          InvocationType: 'RequestResponse',
          Payload: Buffer.from(JSON.stringify(payload)),
        }),
        { abortSignal: controller.signal },
      );
    } catch {
      throw unavailable('Availability Service could not be invoked');
    } finally {
      clearTimeout(timer);
    }
    if (output.FunctionError) throw unavailable('Availability Service failed');
    return parseEnvelope(output.Payload ? Buffer.from(output.Payload).toString('utf8') : '');
  }
}

export function parseEnvelope(raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unavailable('Availability Service returned an unreadable response');
  }
  const envelope = (parsed && typeof parsed === 'object' ? parsed : {}) as {
    data?: unknown;
    error?: { code?: unknown; message?: unknown; statusCode?: unknown };
  };
  if (envelope.error) {
    if (envelope.error.statusCode === 400 || envelope.error.code === 'VALIDATION_ERROR') {
      throw new BaseError(typeof envelope.error.message === 'string' ? envelope.error.message : 'Request rejected', 400, 'VALIDATION_ERROR');
    }
    throw unavailable('Availability Service rejected the request');
  }
  return envelope.data;
}

function unavailable(message: string): BaseError {
  return new BaseError(message, 502, 'DEPENDENCY_UNAVAILABLE', undefined, { retryable: true });
}
