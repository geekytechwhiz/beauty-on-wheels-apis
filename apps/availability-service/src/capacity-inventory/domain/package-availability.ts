import {
  PACKAGE_AVAILABILITY_INVENTORY_MODE,
  PACKAGE_AVAILABILITY_LIMITS,
  PACKAGE_AVAILABILITY_SOURCE,
  PACKAGE_AVAILABILITY_STATUS,
  SUBSCRIPTION_COUNT_CLASSIFICATION,
  type PackageAvailabilityInventoryMode,
  type PackageAvailabilityRequirements,
  type PackageAvailabilityStatus,
  type SubscriptionCountClassification,
} from '@api-hub/event-platform';

import { checksumOf } from './manifest';

export {
  PACKAGE_AVAILABILITY_INVENTORY_MODE,
  PACKAGE_AVAILABILITY_LIMITS,
  PACKAGE_AVAILABILITY_SOURCE,
  PACKAGE_AVAILABILITY_STATUS,
  SUBSCRIPTION_COUNT_CLASSIFICATION,
};
export type { PackageAvailabilityInventoryMode, PackageAvailabilityRequirements, PackageAvailabilityStatus, SubscriptionCountClassification };

/**
 * Bumped whenever the feasibility rules change (planner, recurrence, pool
 * selection). It is part of the profile hash, so projections computed under
 * older rules are never read as current.
 */
export const ALLOCATION_POLICY_VERSION = 1;

export const PACKAGE_AVAILABILITY_SCHEMA_VERSION = 1;

/** Business timezone Booking falls back to when a visit window has none (see Booking `resolvePlanTimezone`). */
export const DEFAULT_VISIT_WINDOW_TIMEZONE = 'Asia/Kolkata';

/** Machine-readable reasons behind a non-available status (internal, never shown to customers verbatim). */
export const AVAILABILITY_REASON = {
  PROJECTION_PENDING: 'projectionPending',
  PROJECTION_STALE: 'projectionStale',
  EVALUATION_FAILED: 'evaluationFailed',
  SEARCH_EXHAUSTED: 'searchExhausted',
  EVALUATION_BUDGET_EXHAUSTED: 'evaluationBudgetExhausted',
  NO_CAPACITY_POOL: 'noCapacityPool',
  NO_ELIGIBLE_SUPPLY: 'noEligibleSupply',
  CAPACITY_EXHAUSTED: 'capacityExhausted',
  HORIZON_NOT_COVERED: 'horizonNotCovered',
  COMMITMENT_SALES_BLOCKED: 'commitmentSalesBlocked',
  SUPPLY_CONFLICT: 'supplyConflict',
  OVERCOMMITTED: 'overcommitted',
  PENDING_ALLOCATION_MIGRATION: 'pendingAllocationMigration',
  INVENTORY_NOT_GENERATED: 'inventoryNotGenerated',
  INVENTORY_GENERATING: 'inventoryGenerating',
  SUPPLY_CHANGE_IN_PROGRESS: 'supplyChangeInProgress',
  UNSUPPORTED_CONFIGURATION: 'unsupportedConfiguration',
  START_DATE_NOT_PERMITTED: 'startDateNotPermitted',
  DEPENDENCY_UNAVAILABLE: 'dependencyUnavailable',
  /** A candidate pool plans in a different timezone from the visit window, so civil dates would disagree. */
  TIMEZONE_MISMATCH: 'timezoneMismatch',
} as const;
export type AvailabilityReason = (typeof AVAILABILITY_REASON)[keyof typeof AVAILABILITY_REASON];

/**
 * Inputs that materially change recurring feasibility. Vehicle type is not part of
 * it: Catalog resolves one per-visit duration per service for every supported
 * vehicle, so vehicles with identical requirements share one profile. If durations
 * ever become vehicle-specific they flow in through `services` and split the hash.
 */
export interface AvailabilityProfile {
  profileHash: string;
  communityId: string;
  packageId: string;
  packageRevision: number;
  visitWindowId: string;
  planningStartDate: string;
  autoRenew: boolean;
  horizonMonths: number;
  allocationPolicyVersion: number;
  /** Fulfilment vendors the sales control allows; empty means any pool in the community. */
  vendorScope: string[];
}

export function visitWindowTimezone(requirements: Pick<PackageAvailabilityRequirements, 'visitWindow'>): string {
  return requirements.visitWindow.timezone?.trim() || DEFAULT_VISIT_WINDOW_TIMEZONE;
}

export function vendorScopeOf(requirements: Pick<PackageAvailabilityRequirements, 'sales'>): string[] {
  const vendors = new Set(requirements.sales.fulfilmentVendorIds);
  if (requirements.sales.vendorId) vendors.add(requirements.sales.vendorId);
  return [...vendors].sort();
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

/** Canonical hash material: every field that can change the allocation, nothing else. */
export function availabilityProfileMaterial(
  requirements: PackageAvailabilityRequirements,
  planningStartDate: string,
  autoRenew: boolean,
  horizonMonths: number,
): Record<string, unknown> {
  const window = requirements.visitWindow;
  return {
    allocationPolicyVersion: ALLOCATION_POLICY_VERSION,
    requirementsSchemaVersion: requirements.schemaVersion,
    communityId: requirements.sales.communityId,
    packageId: requirements.packageId,
    packageRevision: requirements.packageRevision,
    billingPeriod: requirements.billingPeriod,
    visitWindow: {
      visitWindowId: window.visitWindowId,
      allDay: window.allDay,
      startTime: window.allDay ? undefined : window.startTime,
      endTime: window.allDay ? undefined : window.endTime,
      preferredDays: sorted(window.preferredDays.map((day) => day.trim().toUpperCase())),
      timezone: visitWindowTimezone(requirements),
    },
    services: [...requirements.services]
      .map((service) => ({
        serviceId: service.serviceId,
        visitsPerPeriod: service.visitsPerPeriod,
        durationMinutes: service.durationMinutes,
        // Only when present, so profiles of packages without a rule keep their hash.
        ...(service.recurrence ? { recurrence: service.recurrence } : {}),
      }))
      .sort((left, right) => (left.serviceId < right.serviceId ? -1 : left.serviceId > right.serviceId ? 1 : 0)),
    sales: {
      vendorScope: vendorScopeOf(requirements),
      capacityCommitmentIds: sorted(requirements.sales.capacityCommitmentIds),
    },
    planningStartDate,
    autoRenew,
    horizonMonths,
  };
}

export function buildAvailabilityProfile(
  requirements: PackageAvailabilityRequirements,
  planningStartDate: string,
  autoRenew: boolean,
  horizonMonths: number,
): AvailabilityProfile {
  return {
    profileHash: checksumOf(availabilityProfileMaterial(requirements, planningStartDate, autoRenew, horizonMonths)),
    communityId: requirements.sales.communityId,
    packageId: requirements.packageId,
    packageRevision: requirements.packageRevision,
    visitWindowId: requirements.visitWindow.visitWindowId,
    planningStartDate,
    autoRenew,
    horizonMonths,
    allocationPolicyVersion: ALLOCATION_POLICY_VERSION,
    vendorScope: vendorScopeOf(requirements),
  };
}

/** Pool-scoped provenance: per pool, the inventory mutation watermark and published revision read before evaluation. */
export interface PoolProvenance {
  mutationVersion: number;
  inventoryRevision: number;
}

/** Internal signals that are never summed into availability but must stay visible. */
export interface AvailabilitySignals {
  salesBlockedMinutes: number;
  supplyConflictMinutes: number;
  pendingMigrationMinutes: number;
  overcommittedBuckets: number;
}

export function emptySignals(): AvailabilitySignals {
  return { salesBlockedMinutes: 0, supplyConflictMinutes: 0, pendingMigrationMinutes: 0, overcommittedBuckets: 0 };
}

/** Outcome of one advisory evaluation of a profile (no inventory is touched). */
export interface AvailabilityEvaluation {
  status: PackageAvailabilityStatus;
  availableSubscriptions?: number;
  countClassification: SubscriptionCountClassification;
  evaluationLimit: number;
  /** Proven maximum (allocation-independent minute bound); exact when equal to the count. */
  upperBound?: number;
  reasonCode?: AvailabilityReason;
  inventoryMode: PackageAvailabilityInventoryMode;
  planningEndDateExclusive?: string;
  dependencyPoolIds: string[];
  provenance: Record<string, PoolProvenance>;
  signals: AvailabilitySignals;
  plannerRuns: number;
  evaluationStartedAt: string;
  durationMs: number;
}
