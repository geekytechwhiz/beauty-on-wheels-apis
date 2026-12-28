import type { ServiceRecurrence } from '@api-hub/event-platform';

import { awaitingSupply, purchasableOn, servedVisitWindows } from '../domain/sales-supply';
import {
  getPlatformPackagesRepository,
  type PlatformPackageRevision,
  type PlatformPackageSalesControl,
  type PlatformPackagesRepository,
} from '../repositories/platform-packages.repository';

export const ALLOCATION_REQUIREMENTS_SCHEMA_VERSION = 1;

export const ALLOCATION_REQUIREMENTS_ERROR = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  PACKAGE_NOT_FOUND: 'PACKAGE_NOT_FOUND',
  PACKAGE_NOT_SELLABLE: 'PACKAGE_NOT_SELLABLE',
  PACKAGE_REVISION_CHANGED: 'PACKAGE_REVISION_CHANGED',
  VEHICLE_TYPE_NOT_SUPPORTED: 'VEHICLE_TYPE_NOT_SUPPORTED',
  VISIT_WINDOW_NOT_SUPPORTED: 'VISIT_WINDOW_NOT_SUPPORTED',
  SERVICE_DURATION_NOT_CONFIGURED: 'SERVICE_DURATION_NOT_CONFIGURED',
} as const;
export type AllocationRequirementsErrorCode =
  (typeof ALLOCATION_REQUIREMENTS_ERROR)[keyof typeof ALLOCATION_REQUIREMENTS_ERROR];

export class AllocationRequirementsError extends Error {
  constructor(
    readonly code: AllocationRequirementsErrorCode,
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'AllocationRequirementsError';
  }
}

export interface AllocationRequirementsRequest {
  packageId?: unknown;
  communityId?: unknown;
  vehicleType?: unknown;
  visitWindowId?: unknown;
  /** Revision the caller priced and showed to the customer; must still be the published one. */
  packageRevision?: unknown;
}

export interface AllocationServiceRequirement {
  serviceId: string;
  name: string;
  categoryId: string;
  visitsPerPeriod: number;
  /** Crew minutes for one visit of this service (identical for every supported vehicle type). */
  durationMinutes: number;
  /** Workers needed at the same time. Absent = 1. */
  requiredWorkers?: number;
  /** Absent = `visitsPerPeriod` visits per billing cycle on any preferred day. */
  recurrence?: ServiceRecurrence;
}

/**
 * Immutable capacity-planning view of one published package revision, used by
 * Availability Service to plan crew-minute allocations. Durations come from the
 * revision, never from the caller.
 */
export interface AllocationRequirements {
  schemaVersion: typeof ALLOCATION_REQUIREMENTS_SCHEMA_VERSION;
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
  services: AllocationServiceRequirement[];
  sales: {
    communityId: string;
    vendorId?: string;
    fulfilmentVendorIds: string[];
    capacityCommitmentIds: string[];
  };
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AllocationRequirementsError(ALLOCATION_REQUIREMENTS_ERROR.VALIDATION_ERROR, `${field} is required`, 400);
  }
  return value.trim();
}

function salesOpen(control: PlatformPackageSalesControl | null, nowIso: string): control is PlatformPackageSalesControl {
  return Boolean(
    control &&
      control.enabled &&
      (!control.effectiveFrom || control.effectiveFrom <= nowIso) &&
      (!control.effectiveUntil || control.effectiveUntil > nowIso),
  );
}

export class AllocationRequirementsService {
  constructor(
    private readonly packages: PlatformPackagesRepository = getPlatformPackagesRepository(),
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  async resolve(input: AllocationRequirementsRequest): Promise<AllocationRequirements> {
    const packageId = text(input.packageId, 'packageId');
    const communityId = text(input.communityId, 'communityId');
    const vehicleType = text(input.vehicleType, 'vehicleType');
    const visitWindowId = text(input.visitWindowId, 'visitWindowId');
    if (input.packageRevision !== undefined && (!Number.isInteger(input.packageRevision) || (input.packageRevision as number) < 1)) {
      throw new AllocationRequirementsError(ALLOCATION_REQUIREMENTS_ERROR.VALIDATION_ERROR, 'packageRevision must be a positive integer', 400);
    }

    const [current, control] = await Promise.all([
      this.packages.getPackage(packageId),
      this.packages.getSalesControl(packageId, communityId),
    ]);
    if (!current) {
      throw new AllocationRequirementsError(ALLOCATION_REQUIREMENTS_ERROR.PACKAGE_NOT_FOUND, `Package ${packageId} not found`, 404);
    }
    if (!salesOpen(control, this.now()) || awaitingSupply(control) || current.status === 'paused' || current.status === 'archived' || !current.publishedVersion) {
      throw new AllocationRequirementsError(
        ALLOCATION_REQUIREMENTS_ERROR.PACKAGE_NOT_SELLABLE,
        `Package ${packageId} is not on sale in community ${communityId}`,
        409,
      );
    }
    if (input.packageRevision !== undefined && input.packageRevision !== current.publishedVersion) {
      throw new AllocationRequirementsError(
        ALLOCATION_REQUIREMENTS_ERROR.PACKAGE_REVISION_CHANGED,
        `Package ${packageId} revision ${String(input.packageRevision)} is no longer the published revision`,
        409,
      );
    }
    const revision: PlatformPackageRevision | null = await this.packages.getRevision(packageId, current.publishedVersion);
    if (revision && !purchasableOn(revision, this.now())) {
      throw new AllocationRequirementsError(
        ALLOCATION_REQUIREMENTS_ERROR.PACKAGE_NOT_SELLABLE,
        `Package ${packageId} is outside its sale dates`,
        409,
      );
    }
    return buildAllocationRequirements(
      { packageId, packageRevision: current.publishedVersion, communityId, vehicleType, visitWindowId },
      revision,
      control,
    );
  }
}

/**
 * Pure derivation of the planning view from an already loaded published
 * revision and open sales control. Shared by checkout resolution and package
 * discovery so both describe the same profile.
 */
export function buildAllocationRequirements(
  input: { packageId: string; packageRevision: number; communityId: string; vehicleType: string; visitWindowId: string },
  revision: PlatformPackageRevision | null,
  control: PlatformPackageSalesControl,
): AllocationRequirements {
  const { packageId, packageRevision, communityId, vehicleType, visitWindowId } = input;
  if (!revision || revision.status !== 'published') {
    throw new AllocationRequirementsError(
      ALLOCATION_REQUIREMENTS_ERROR.PACKAGE_NOT_SELLABLE,
      `Package ${packageId} has no published revision`,
      409,
    );
  }
  if (!revision.vehiclePricing.some((row) => row.vehicleType === vehicleType)) {
    throw new AllocationRequirementsError(
      ALLOCATION_REQUIREMENTS_ERROR.VEHICLE_TYPE_NOT_SUPPORTED,
      `Package ${packageId} does not support vehicle type ${vehicleType}`,
      422,
    );
  }
  // Same narrowing customers see, so discovery, quote and checkout plan the same days.
  const window = (servedVisitWindows(revision, control.supply) ?? []).find((item) => item.visitWindowId === visitWindowId);
  if (!window || !window.preferredDays?.length || (!window.allDay && (!window.startTime || !window.endTime))) {
    throw new AllocationRequirementsError(
      ALLOCATION_REQUIREMENTS_ERROR.VISIT_WINDOW_NOT_SUPPORTED,
      `Visit window ${visitWindowId} is not offered by package ${packageId}`,
      422,
    );
  }
  const services = revision.includedServices.map((service) => {
    if (!Number.isInteger(service.durationMinutes) || service.durationMinutes <= 0 || !Number.isInteger(service.visitsPerPeriod) || service.visitsPerPeriod <= 0) {
      throw new AllocationRequirementsError(
        ALLOCATION_REQUIREMENTS_ERROR.SERVICE_DURATION_NOT_CONFIGURED,
        `Service ${service.serviceKey || service.name} has no valid per-visit duration or entitlement`,
        422,
      );
    }
    return {
      serviceId: service.serviceKey,
      name: service.name,
      categoryId: service.categoryId,
      visitsPerPeriod: service.visitsPerPeriod,
      durationMinutes: service.durationMinutes,
      ...(service.requiredWorkers && service.requiredWorkers > 1 ? { requiredWorkers: service.requiredWorkers } : {}),
      ...(service.recurrence ? { recurrence: service.recurrence } : {}),
    };
  });
  if (services.length === 0) {
    throw new AllocationRequirementsError(
      ALLOCATION_REQUIREMENTS_ERROR.SERVICE_DURATION_NOT_CONFIGURED,
      `Package ${packageId} has no included services`,
      422,
    );
  }
  return {
    schemaVersion: ALLOCATION_REQUIREMENTS_SCHEMA_VERSION,
    packageId,
    packageRevision,
    name: revision.name,
    categoryId: revision.categoryId,
    billingPeriod: revision.billingPeriod,
    vehicleType,
    visitWindow: {
      visitWindowId: window.visitWindowId,
      label: window.label,
      allDay: window.allDay === true,
      ...(window.startTime ? { startTime: window.startTime } : {}),
      ...(window.endTime ? { endTime: window.endTime } : {}),
      preferredDays: [...window.preferredDays],
      ...(window.timezone ? { timezone: window.timezone } : {}),
    },
    services,
    sales: {
      communityId,
      ...(control.vendorId ? { vendorId: control.vendorId } : {}),
      fulfilmentVendorIds: [...(control.fulfilmentVendorIds ?? [])],
      capacityCommitmentIds: [...(control.capacityCommitmentIds ?? [])],
    },
  };
}

let service: AllocationRequirementsService | undefined;

export function getAllocationRequirementsService(): AllocationRequirementsService {
  service ??= new AllocationRequirementsService();
  return service;
}
