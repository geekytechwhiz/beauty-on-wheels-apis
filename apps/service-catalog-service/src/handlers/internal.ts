import { publishCatalogBookingReadiness } from '../events/publish-booking-readiness';
import {
  AllocationRequirementsError,
  getAllocationRequirementsService,
  type AllocationRequirementsRequest,
} from '../services/allocation-requirements.service';
import { PackageStatusLookupError, getPackageStatusService } from '../services/package-status.service';

/** API Gateway shaped events mean an internal function was wired to a route by mistake. */
function isHttpEvent(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const record = event as Record<string, unknown>;
  return 'requestContext' in record || 'httpMethod' in record || 'routeKey' in record || 'rawPath' in record;
}

/**
 * Internal IAM invoke (Availability Service). Resolves the published package
 * revision, per-visit service durations, entitlement and visit window used to
 * plan crew-minute capacity. Never trusts caller-supplied durations.
 */
export const getPackageAllocationRequirements = async (event: AllocationRequirementsRequest | null): Promise<unknown> => {
  if (isHttpEvent(event)) {
    return { error: { code: 'FORBIDDEN', message: 'Internal catalog API is not HTTP-accessible', statusCode: 403 } };
  }
  try {
    return { data: await getAllocationRequirementsService().resolve(event ?? {}) };
  } catch (error) {
    if (error instanceof AllocationRequirementsError) {
      return { error: { code: error.code, message: error.message, statusCode: error.statusCode } };
    }
    return { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Catalog is temporarily unavailable', statusCode: 503 } };
  }
};

/**
 * Internal IAM invoke (Vendor Service). Existence and publication state for
 * package ids so capability and commitment updates can be validated without
 * forwarding a vendor token to admin routes.
 */
export const getCatalogPackageStatus = async (event: { packageIds?: unknown } | null): Promise<unknown> => {
  if (isHttpEvent(event)) {
    return { error: { code: 'FORBIDDEN', message: 'Internal catalog API is not HTTP-accessible', statusCode: 403 } };
  }
  try {
    return { data: await getPackageStatusService().lookup(event ?? {}) };
  } catch (error) {
    if (error instanceof PackageStatusLookupError) {
      return { error: { code: error.code, message: error.message, statusCode: error.statusCode } };
    }
    return { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Catalog is temporarily unavailable', statusCode: 503 } };
  }
};

/** Reconciliation entry point. Commits and publishes the catalog service summary. */
export const getBookingReadinessFacts = async (event: { vendorId?: unknown; correlationId?: unknown } | null): Promise<unknown> => {
  const vendorId = typeof event?.vendorId === 'string' ? event.vendorId.trim() : '';
  if (!vendorId) return { error: { code: 'VALIDATION_ERROR', message: 'vendorId is required', statusCode: 400 } };
  const correlationId = typeof event?.correlationId === 'string' && event.correlationId.trim()
    ? event.correlationId.trim()
    : `catalog-readiness-${vendorId}`;
  return { data: await publishCatalogBookingReadiness({ vendorId, correlationId }) };
};
