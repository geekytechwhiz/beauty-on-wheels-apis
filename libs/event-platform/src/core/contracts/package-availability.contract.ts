/**
 * Catalog ⇄ Availability package-availability contract (IAM-invoked Lambda, no HTTP).
 *
 * Catalog owns package revisions, pricing, entitlements and sales controls and
 * passes them as a trusted requirements snapshot (the same shape Availability
 * reads from `getPackageAllocationRequirements` at checkout). Availability owns
 * inventory and answers whether a complete recurring subscription is feasible.
 * Availability never calls back into Catalog on this path, so there is no
 * request-level cycle.
 *
 * Results are advisory. Only a transactional hold created by Booking checkout
 * reserves capacity, and nothing here is permission to sell while inventory is
 * not authoritative (`bookable` is false for shadow inventory).
 */

import type { ServiceRecurrence } from './service-recurrence.contract';

export const PACKAGE_AVAILABILITY_OPERATION = {
  GET: 'getPackageAvailability',
} as const;

/** Operational availability of one profile. `soldOut` is only reported with proof. */
export const PACKAGE_AVAILABILITY_STATUS = {
  AVAILABLE: 'available',
  LIMITED: 'limited',
  SOLD_OUT: 'soldOut',
  NOT_SUPPORTED: 'notSupported',
  HORIZON_INSUFFICIENT: 'horizonInsufficient',
  SALES_BLOCKED: 'salesBlocked',
  INVENTORY_NOT_READY: 'inventoryNotReady',
  INVENTORY_STALE: 'inventoryStale',
  SUPPLY_CONFLICT: 'supplyConflict',
  UNKNOWN: 'unknown',
} as const;
export type PackageAvailabilityStatus = (typeof PACKAGE_AVAILABILITY_STATUS)[keyof typeof PACKAGE_AVAILABILITY_STATUS];

/**
 * How much an `availableSubscriptions` number may be trusted.
 * - exact: the count equals a proven upper bound.
 * - feasibleLowerBound: at least this many were shown simultaneously feasible.
 * - capped: evaluation stopped at the configured limit; at least this many.
 * - unknown: no count could be established.
 */
export const SUBSCRIPTION_COUNT_CLASSIFICATION = {
  EXACT: 'exact',
  FEASIBLE_LOWER_BOUND: 'feasibleLowerBound',
  CAPPED: 'capped',
  UNKNOWN: 'unknown',
} as const;
export type SubscriptionCountClassification =
  (typeof SUBSCRIPTION_COUNT_CLASSIFICATION)[keyof typeof SUBSCRIPTION_COUNT_CLASSIFICATION];

export const PACKAGE_AVAILABILITY_INVENTORY_MODE = {
  LEGACY: 'legacy',
  SHADOW: 'shadow',
  AUTHORITATIVE: 'authoritative',
} as const;
export type PackageAvailabilityInventoryMode =
  (typeof PACKAGE_AVAILABILITY_INVENTORY_MODE)[keyof typeof PACKAGE_AVAILABILITY_INVENTORY_MODE];

/** Where a returned result came from. */
export const PACKAGE_AVAILABILITY_SOURCE = {
  PROJECTION: 'projection',
  ON_DEMAND: 'onDemand',
  NONE: 'none',
} as const;
export type PackageAvailabilitySource = (typeof PACKAGE_AVAILABILITY_SOURCE)[keyof typeof PACKAGE_AVAILABILITY_SOURCE];

/** Bounded request sizes: a home screen is one call, never one call per package. */
export const PACKAGE_AVAILABILITY_LIMITS = {
  MAX_PROFILES_PER_REQUEST: 25,
  MAX_SERVICES_PER_PROFILE: 10,
} as const;

/** Catalog-derived requirements for one (package revision, vehicle type, visit window). */
export interface PackageAvailabilityRequirements {
  schemaVersion: 1;
  packageId: string;
  packageRevision: number;
  name: string;
  categoryId: string;
  billingPeriod: string;
  vehicleType: string;
  visitWindow: {
    visitWindowId: string;
    label: string;
    allDay: boolean;
    startTime?: string;
    endTime?: string;
    preferredDays: string[];
    timezone?: string;
  };
  services: Array<{
    serviceId: string;
    name: string;
    categoryId: string;
    visitsPerPeriod: number;
    durationMinutes: number;
    /** Admin rule; absent = `visitsPerPeriod` visits per billing cycle. */
    recurrence?: ServiceRecurrence;
  }>;
  sales: {
    communityId: string;
    vendorId?: string;
    fulfilmentVendorIds: string[];
    capacityCommitmentIds: string[];
  };
}

export interface GetPackageAvailabilityRequest {
  communityId: string;
  autoRenew: boolean;
  /** Defaults to today in the visit window timezone, which is what Booking checkout prepares with. */
  requestedStartDate?: string;
  profiles: PackageAvailabilityRequirements[];
  /** At most this many missing or stale profiles are evaluated synchronously; the rest are queued. */
  maxOnDemandEvaluations?: number;
  correlationId?: string;
}

export interface PackageAvailabilityResult {
  packageId: string;
  packageRevision: number;
  vehicleType: string;
  visitWindowId: string;
  availabilityProfileHash: string;
  planningStartDate?: string;
  planningEndDateExclusive?: string;
  status: PackageAvailabilityStatus;
  /** Omitted unless a count was established and the result is fresh. */
  availableSubscriptions?: number;
  countClassification: SubscriptionCountClassification;
  evaluationLimit?: number;
  inventoryMode: PackageAvailabilityInventoryMode;
  /**
   * Permission to attempt checkout, never a reservation. True only while the
   * community's activation scope sells through V2 and the result is available or
   * limited; checkout still holds capacity authoritatively and may refuse.
   */
  bookable: boolean;
  source: PackageAvailabilitySource;
  reasonCode?: string;
  calculatedAt?: string;
  freshUntil?: string;
}

export interface GetPackageAvailabilityResponse {
  communityId: string;
  results: PackageAvailabilityResult[];
  /** Phase 6: engine selling new subscriptions in this community (`closed` while migrating or paused). */
  salesEngine?: 'legacy' | 'v2' | 'closed';
}
