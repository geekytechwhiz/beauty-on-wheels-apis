import { createLogger } from '@api-hub/observability';
import { BaseError, ValidationError } from '@api-hub/utils';

import { InvalidCursorError } from '../repositories/capacity-inventory.repository';
import { getCapacityOverviewService } from '../services/capacity-overview.service';
import { getCapacityQueryService } from '../services/capacity-query.service';
import { getCapacityReconciliationService } from '../services/capacity-reconciliation.service';
import { getSupplyImpactService } from '../services/supply-impact.service';

const logger = createLogger({ service: 'availability-capacity-internal', redactPII: true });

interface InternalErrorBody {
  code: string;
  message: string;
  statusCode: number;
  retryable?: boolean;
  details?: Record<string, unknown>;
}

export type InternalResponse = { data: unknown } | { error: InternalErrorBody };

/**
 * Internal capacity APIs are IAM-invoked Lambdas with no HTTP route; IAM
 * (lambda:InvokeFunction) is the enforcement boundary. An API Gateway shaped
 * event means the function was wired to a route by mistake, so it is refused.
 */
export function isHttpEvent(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const record = event as Record<string, unknown>;
  return 'requestContext' in record || 'httpMethod' in record || 'routeKey' in record || 'rawPath' in record;
}

function fail(error: unknown, operation: string): { error: InternalErrorBody } {
  if (error instanceof BaseError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        statusCode: error.statusCode,
        ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
        ...(error.metadata ? { details: error.metadata } : {}),
      },
    };
  }
  if (error instanceof InvalidCursorError) {
    return { error: { code: 'VALIDATION_ERROR', message: error.message, statusCode: 400 } };
  }
  logger.error({ event: 'capacity_internal_api_failed', operation, error: error instanceof Error ? error.message : String(error) });
  return {
    error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Capacity inventory is temporarily unavailable', statusCode: 503 },
  };
}

export function internal<T extends Record<string, unknown>>(
  operation: string,
  run: (input: T) => Promise<unknown>,
): (event: T | null) => Promise<InternalResponse> {
  return async (event) => {
    if (isHttpEvent(event)) {
      logger.warn({ event: 'capacity_internal_api_http_rejected', operation });
      return { error: { code: 'FORBIDDEN', message: 'Internal capacity API is not HTTP-accessible', statusCode: 403 } };
    }
    try {
      return { data: await run((event ?? {}) as T) };
    } catch (error) {
      return fail(error, operation);
    }
  };
}

export const getCommunityCapacityPools = internal('getCommunityCapacityPools', (input) =>
  getCapacityQueryService().listCommunityPools(input),
);

export const getCapacityPoolInventory = internal('getCapacityPoolInventory', (input) =>
  getCapacityQueryService().getPoolInventory(input),
);

export const getCommunityCapacityInventory = internal('getCommunityCapacityInventory', (input) =>
  getCapacityQueryService().getCommunityInventory(input),
);

export const getVendorCapacityUtilization = internal('getVendorCapacityUtilization', (input) =>
  getCapacityQueryService().getVendorUtilization(input),
);

export const getVendorCapacityReadiness = internal('getVendorCapacityReadiness', (input) =>
  getCapacityQueryService().getVendorReadiness(input),
);

/** One vendor's capacity, open issues included. The caller authorizes the vendor. */
export const getVendorCapacityOverview = internal<{ vendorId?: unknown; communityId?: unknown; fromDate?: unknown; toDate?: unknown }>(
  'getVendorCapacityOverview',
  async ({ vendorId, communityId, fromDate, toDate }) => {
    if (typeof vendorId !== 'string' || !vendorId.trim()) throw new ValidationError('vendorId is required');
    const service = getCapacityOverviewService();
    const [overview, issues] = await Promise.all([
      service.getOverview({ vendorId, communityId, fromDate, toDate }),
      service.listIssues({ vendorId, communityId }),
    ]);
    return { ...overview, issues: issues.items, issuesTruncated: issues.truncated };
  },
);

export const getCapacityGenerationStatus = internal('getCapacityGenerationStatus', (input) =>
  getCapacityQueryService().getGenerationStatus(input),
);

export const getCapacityInventoryConflicts = internal('getCapacityInventoryConflicts', (input) =>
  getCapacityQueryService().getConflicts(input),
);

export const assessCapacitySupplyChange = internal('assessCapacitySupplyChange', (input) =>
  getSupplyImpactService().assess(input),
);

export const reconcileCapacityInventory = internal<{ capacityPoolId?: unknown; correlationId?: unknown }>(
  'reconcileCapacityInventory',
  (input) =>
    getCapacityReconciliationService().reconcilePool({
      capacityPoolId: input.capacityPoolId,
      correlationId: typeof input.correlationId === 'string' ? input.correlationId : undefined,
    }),
);
