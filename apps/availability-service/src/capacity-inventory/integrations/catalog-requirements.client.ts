import { ENTITLEMENT_POLICY, RECURRENCE_FREQUENCY, SERVICE_WEEKDAYS } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { z } from 'zod';

import { capacityInventoryConfig } from '../config';
import { CAPACITY_ERROR, CapacityReservationError, capacityError } from '../domain/reservation-errors';
import { CAPACITY_METRIC, recordCapacityMetric } from '../services/capacity-metrics';
import { SdkLambdaInvoker, type LambdaInvoker } from './vendor-supply.client';

const logger = createLogger({ service: 'availability-catalog-requirements-client', redactPII: true });

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export const RequirementsSchema = z.object({
  schemaVersion: z.literal(1),
  packageId: z.string().min(1),
  packageRevision: z.number().int().positive(),
  name: z.string(),
  categoryId: z.string(),
  billingPeriod: z.string().min(1),
  vehicleType: z.string().min(1),
  visitWindow: z.object({
    visitWindowId: z.string().min(1),
    label: z.string(),
    allDay: z.boolean(),
    startTime: z.string().regex(CLOCK).optional(),
    endTime: z.string().regex(CLOCK).optional(),
    preferredDays: z.array(z.string().min(1)).min(1),
    timezone: z.string().optional(),
  }),
  services: z
    .array(
      z.object({
        serviceId: z.string().min(1),
        name: z.string(),
        categoryId: z.string(),
        visitsPerPeriod: z.number().int().positive(),
        durationMinutes: z.number().int().positive(),
        requiredWorkers: z.number().int().positive().optional(),
        recurrence: z
          .object({
            // An unknown frequency or policy must fail loudly: planning it as something else would sell the wrong washes.
            frequency: z.literal(RECURRENCE_FREQUENCY.WEEKLY),
            interval: z.number().int().positive(),
            visitsPerWeek: z.number().int().min(1).max(7),
            daysOfWeek: z.array(z.enum(SERVICE_WEEKDAYS)).min(1).optional(),
            entitlementPolicy: z.enum([ENTITLEMENT_POLICY.EVERY_OCCURRENCE, ENTITLEMENT_POLICY.FIXED_PER_BILLING_CYCLE]),
          })
          .optional(),
      }),
    )
    .min(1),
  sales: z.object({
    communityId: z.string().min(1),
    vendorId: z.string().optional(),
    fulfilmentVendorIds: z.array(z.string()),
    capacityCommitmentIds: z.array(z.string()),
  }),
});
export type CatalogAllocationRequirements = z.infer<typeof RequirementsSchema>;

const ResponseSchema = z.union([
  z.object({ data: RequirementsSchema }),
  z.object({ error: z.object({ code: z.string(), message: z.string(), statusCode: z.number() }) }),
]);

export interface CatalogRequirementsQuery {
  packageId: string;
  communityId: string;
  vehicleType: string;
  visitWindowId: string;
  packageRevision?: number;
}

export interface CatalogRequirementsClient {
  resolve(query: CatalogRequirementsQuery, correlationId?: string): Promise<CatalogAllocationRequirements>;
}

/** Catalog business rejections mapped onto reservation error codes; anything else is a contract problem. */
const CATALOG_REJECTION: Record<string, (typeof CAPACITY_ERROR)[keyof typeof CAPACITY_ERROR]> = {
  VALIDATION_ERROR: CAPACITY_ERROR.VALIDATION_ERROR,
  PACKAGE_NOT_FOUND: CAPACITY_ERROR.OFFERING_NOT_SUPPORTED,
  PACKAGE_NOT_SELLABLE: CAPACITY_ERROR.SALES_BLOCKED,
  PACKAGE_REVISION_CHANGED: CAPACITY_ERROR.MANIFEST_INVALID,
  VEHICLE_TYPE_NOT_SUPPORTED: CAPACITY_ERROR.OFFERING_NOT_SUPPORTED,
  VISIT_WINDOW_NOT_SUPPORTED: CAPACITY_ERROR.VISIT_WINDOW_NOT_SUPPORTED,
  SERVICE_DURATION_NOT_CONFIGURED: CAPACITY_ERROR.SERVICE_DURATION_NOT_CONFIGURED,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Typed client for Catalog `getPackageAllocationRequirements` (IAM-invoked Lambda).
 * Service durations and entitlements always come from here, never from the caller.
 */
export class LambdaCatalogRequirementsClient implements CatalogRequirementsClient {
  constructor(
    private readonly invoker: LambdaInvoker = new SdkLambdaInvoker(),
    private readonly options = {
      functionName: capacityInventoryConfig().catalogRequirementsFunctionName,
      timeoutMs: capacityInventoryConfig().catalogRequirementsTimeoutMs,
      maxAttempts: capacityInventoryConfig().catalogRequirementsMaxAttempts,
      backoffMs: 200,
    },
  ) {}

  async resolve(query: CatalogRequirementsQuery, correlationId?: string): Promise<CatalogAllocationRequirements> {
    if (!this.options.functionName.trim()) {
      throw capacityError(CAPACITY_ERROR.DEPENDENCY_MISCONFIGURED, 'Catalog allocation requirements function is not configured');
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.options.maxAttempts; attempt += 1) {
      try {
        return await this.resolveOnce(query, correlationId);
      } catch (error) {
        lastError = error;
        if (error instanceof CapacityReservationError && error.reservationCode !== CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE) throw error;
        logger.warn({
          event: 'catalog_requirements_read_failed',
          attempt,
          correlationId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (attempt < this.options.maxAttempts) await sleep(this.options.backoffMs * 2 ** (attempt - 1));
      }
    }
    recordCapacityMetric(CAPACITY_METRIC.CATALOG_REQUIREMENTS_FAILURE);
    if (lastError instanceof CapacityReservationError) throw lastError;
    throw capacityError(CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE, 'Catalog allocation requirements are unavailable');
  }

  private async resolveOnce(query: CatalogRequirementsQuery, correlationId?: string): Promise<CatalogAllocationRequirements> {
    let output: { functionError?: string; payload: string };
    try {
      output = await this.invoker.invoke(
        this.options.functionName,
        { ...query, ...(correlationId ? { correlationId } : {}) },
        this.options.timeoutMs,
      );
    } catch (error) {
      throw capacityError(
        CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE,
        error instanceof Error && error.name === 'AbortError'
          ? `Catalog requirements read timed out after ${this.options.timeoutMs}ms`
          : 'Catalog requirements invoke failed',
      );
    }
    if (output.functionError) {
      throw capacityError(CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE, `Catalog requirements function error: ${output.functionError}`);
    }
    let json: unknown;
    try {
      json = output.payload ? JSON.parse(output.payload) : undefined;
    } catch {
      throw capacityError(CAPACITY_ERROR.DEPENDENCY_MISCONFIGURED, 'Catalog requirements response is not JSON');
    }
    const parsed = ResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw capacityError(CAPACITY_ERROR.DEPENDENCY_MISCONFIGURED, 'Catalog requirements response violates the contract');
    }
    if ('error' in parsed.data) {
      const { code, message, statusCode } = parsed.data.error;
      if (statusCode >= 500 || code === 'DEPENDENCY_UNAVAILABLE') {
        throw capacityError(CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE, `Catalog unavailable: ${message}`);
      }
      const mapped = CATALOG_REJECTION[code];
      if (!mapped) throw capacityError(CAPACITY_ERROR.DEPENDENCY_MISCONFIGURED, `Catalog returned unknown error ${code}`);
      throw capacityError(mapped, message, { catalogCode: code });
    }
    const data = parsed.data.data;
    if (
      data.packageId !== query.packageId ||
      data.vehicleType !== query.vehicleType ||
      data.visitWindow.visitWindowId !== query.visitWindowId ||
      data.sales.communityId !== query.communityId ||
      (query.packageRevision !== undefined && data.packageRevision !== query.packageRevision)
    ) {
      throw capacityError(CAPACITY_ERROR.DEPENDENCY_MISCONFIGURED, 'Catalog requirements response does not match the request');
    }
    return data;
  }
}

let client: CatalogRequirementsClient | undefined;

export function getCatalogRequirementsClient(): CatalogRequirementsClient {
  client ??= new LambdaCatalogRequirementsClient();
  return client;
}
