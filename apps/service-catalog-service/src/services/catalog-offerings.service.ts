import { BaseError, LambdaRequest, NotFoundError } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { INITIAL_CATALOG_VERSION } from '../domain/catalog-version';
import { OFFERING_STATUS, OFFERING_TYPE, type OfferingLifecycleStatus } from '../domain/offering-lifecycle';
import { resolveCallerVendor } from '../integrations/vendor-self';
import {
  CatalogOfferingsRepository,
  getCatalogOfferingsRepository,
} from '../repositories/catalog-offerings.repository';
import {
  getPackagesRepository,
  PackagesRepository,
} from '../repositories/packages.repository';
import {
  getServicesRepository,
  ServicesRepository,
} from '../repositories/services.repository';
import {
  getOfferingCommunitiesService,
  OfferingCommunitiesService,
} from './offering-communities.service';
import { type ValidatedIncludedService } from '../schemas/offerings.schema';
import {
  OfferingEntity,
  PackageEntity,
  ServiceEntity,
} from '../utils/types/catalog-domain.types';
import {
  deriveOfferingEntitlements,
  type OfferingEntitlement,
} from '../domain/offering-entitlements';
import { resolveVehiclePricing } from '../domain/vehicle-pricing';

export interface OfferingVisitWindowResponse {
  visitWindowId: string;
  label: string;
  allDay?: boolean;
  startTime?: string;
  endTime?: string;
  preferredDays?: Array<'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN'>;
  timezone?: string;
}

export interface OfferingCommunityEligibility {
  communityId: string;
  status: string;
  approvalStatus?: string;
}

export interface OfferingApiResponse {
  offeringId: string;
  offeringType: string;
  vendorId: string;
  categoryId: string;
  name: string;
  description?: string;
  billingPeriod: string;
  currency: string;
  vehiclePricing: Array<{
    vehicleType: string;
    price: number;
    /**
     * Total package duration across visits in the billing period for this
     * vehicle. Per-visit duration is on includedServices[].durationMinutes.
     */
    durationMinutes: number;
  }>;
  vehicleTypes: string[];
  includedServices: ValidatedIncludedService[];
  /** Computed entitlement identities and quantities for booking/plan clients. */
  entitlements: OfferingEntitlement[];
  /** Optional package validity in days (purchase window for oneTime packages). */
  validityDays?: number;
  /** Package-defined preferred visit windows (not confirmed slots). */
  visitWindows?: OfferingVisitWindowResponse[];
  /**
   * Community eligibility for booking. branchId is intentionally absent —
   * package offerings are community-based.
   */
  communities?: OfferingCommunityEligibility[];
  status: OfferingLifecycleStatus;
  active: boolean;
  version: number;
  displayOrder: number;
  createdAt: string;
  updatedAt: string;
  /** Present when the row is a legacy SERVICE/PACKAGE bridged for booking. */
  legacySource?: 'SERVICE' | 'PACKAGE';
}

export class CatalogOfferingsService {

  constructor(
    private readonly offerings: CatalogOfferingsRepository = getCatalogOfferingsRepository(),
    private readonly services: ServicesRepository = getServicesRepository(),
    private readonly packages: PackagesRepository = getPackagesRepository(),
    private readonly communities: OfferingCommunitiesService = getOfferingCommunitiesService(),
  ) {}

  async getById(request: LambdaRequest): Promise<OfferingApiResponse> {
    const offeringId = requiredParam(request, 'offeringId');
    const consistent = readConsistent(request);
    const callerVendorId = await optionalCallerVendorId(request);

    const modern = await this.offerings.findById(offeringId, consistent);
    if (modern) {
      const isOwner = callerVendorId !== undefined && modern.vendorId === callerVendorId;
      if (modern.status === OFFERING_STATUS.ARCHIVED && !isOwner) {
        throw new NotFoundError(`Offering not found: ${offeringId}`);
      }
      if (!isOwner && modern.status !== OFFERING_STATUS.PUBLISHED) {
        throw new NotFoundError(`Offering not found: ${offeringId}`);
      }
      const communities = await this.communities.listViews(offeringId, consistent);
      return mapOffering(modern, communities);
    }

    return this.loadLegacyOffering(offeringId, callerVendorId, consistent);
  }

  /**
   * Booking and vendor enablement still reference legacy SERVICE/PACKAGE ids.
   * Detail reads bridge those rows so removing `/services` and `/packages`
   * HTTP does not break existing bookings.
   */
  private async loadLegacyOffering(
    offeringId: string,
    callerVendorId: string | undefined,
    consistent: boolean,
  ): Promise<OfferingApiResponse> {
    const communities = await this.communities.listViews(offeringId, consistent);
    const communityPayload = communities.map((entry) => ({
      communityId: entry.communityId,
      status: entry.status,
      ...(entry.approvalStatus === undefined ? {} : { approvalStatus: entry.approvalStatus }),
    }));

    const service = await this.services.findByServiceId(offeringId, consistent);
    if (service) {
      const isOwner = callerVendorId !== undefined && service.vendorId === callerVendorId;
      if (!service.active && !isOwner) {
        throw new NotFoundError(`Offering not found: ${offeringId}`);
      }
      return {
        ...mapLegacyService(service),
        ...(communityPayload.length > 0 ? { communities: communityPayload } : {}),
      };
    }

    const pkg = await this.packages.findById(offeringId);
    if (pkg) {
      const isOwner = callerVendorId !== undefined && pkg.vendorId === callerVendorId;
      if (!pkg.active && !isOwner) {
        throw new NotFoundError(`Offering not found: ${offeringId}`);
      }
      const items = await this.packages.listPackageItems(offeringId);
      return {
        ...mapLegacyPackage(pkg, items.map((item) => item.refId)),
        ...(communityPayload.length > 0 ? { communities: communityPayload } : {}),
      };
    }

    throw new NotFoundError(`Offering not found: ${offeringId}`);
  }
}

function mapOffering(
  entity: OfferingEntity,
  communities: ReadonlyArray<{ communityId: string; status: string; approvalStatus?: string }> = [],
): OfferingApiResponse {
  return {
    offeringId: entity.offeringId,
    offeringType: entity.offeringType,
    vendorId: entity.vendorId,
    categoryId: entity.categoryId,
    name: entity.name,
    ...(entity.description === undefined ? {} : { description: entity.description }),
    billingPeriod: entity.billingPeriod,
    currency: entity.currency,
    ...(entity.validityDays === undefined ? {} : { validityDays: entity.validityDays }),
    vehiclePricing: entity.vehiclePricing.map((entry) => ({ ...entry })),
    vehicleTypes: [...entity.vehicleTypes],
    includedServices: entity.includedServices.map((entry) => ({ ...entry })),
    entitlements: deriveOfferingEntitlements(entity.includedServices),
    ...(entity.visitWindows === undefined
      ? {}
      : { visitWindows: entity.visitWindows.map((entry) => ({ ...entry })) }),
    ...(communities.length > 0
      ? {
        communities: communities.map((entry) => ({
          communityId: entry.communityId,
          status: entry.status,
          ...(entry.approvalStatus === undefined ? {} : { approvalStatus: entry.approvalStatus }),
        })),
      }
      : {}),
    status: entity.status,
    active: entity.active,
    version: entity.version,
    displayOrder: entity.displayOrder,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

function mapLegacyService(entity: ServiceEntity): OfferingApiResponse {
  const vehiclePricing = resolveVehiclePricing(entity).map((entry) => ({
    vehicleType: entry.vehicleType,
    /** Bridge legacy major-unit prices into minor units for the unified contract. */
    price: Math.round(entry.price * 100),
    durationMinutes: entry.durationMinutes,
  }));
  return {
    offeringId: entity.serviceId,
    offeringType: OFFERING_TYPE.SERVICE,
    vendorId: entity.vendorId,
    categoryId: entity.categoryId,
    name: entity.name,
    ...(entity.description === undefined ? {} : { description: entity.description }),
    billingPeriod: 'oneTime',
    currency: 'INR',
    vehiclePricing,
    vehicleTypes: vehiclePricing.map((entry) => entry.vehicleType),
    includedServices: [{
      name: entity.name,
      ...(entity.description === undefined ? {} : { description: entity.description }),
      categoryId: entity.categoryId,
      visitsPerPeriod: 1,
      durationMinutes: entity.durationMinutes,
    }],
    entitlements: deriveOfferingEntitlements([{
      name: entity.name,
      categoryId: entity.categoryId,
      visitsPerPeriod: 1,
      durationMinutes: entity.durationMinutes,
    }]),
    status: entity.active ? OFFERING_STATUS.PUBLISHED : OFFERING_STATUS.PAUSED,
    active: entity.active,
    version: entity.version ?? INITIAL_CATALOG_VERSION,
    displayOrder: entity.displayOrder,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    legacySource: 'SERVICE',
  };
}

function mapLegacyPackage(
  entity: PackageEntity,
  refIds: string[],
): OfferingApiResponse {
  const priceMinor = Math.round(entity.discountedPrice * 100);
  return {
    offeringId: entity.packageId,
    offeringType: OFFERING_TYPE.PACKAGE,
    vendorId: entity.vendorId,
    categoryId: 'legacy',
    name: entity.name,
    ...(entity.description === undefined ? {} : { description: entity.description }),
    billingPeriod: 'oneTime',
    currency: 'INR',
    vehiclePricing: [{
      vehicleType: 'SEDAN',
      price: priceMinor,
      durationMinutes: 60,
    }],
    vehicleTypes: ['SEDAN'],
    includedServices: refIds.map((refId) => ({
      name: refId,
      categoryId: 'legacy',
      visitsPerPeriod: 1,
      durationMinutes: 60,
    })),
    entitlements: deriveOfferingEntitlements(refIds.map((refId) => ({
      name: refId,
      categoryId: 'legacy',
      visitsPerPeriod: 1,
      durationMinutes: 60,
    }))),
    status: entity.active ? OFFERING_STATUS.PUBLISHED : OFFERING_STATUS.PAUSED,
    active: entity.active,
    version: entity.version ?? INITIAL_CATALOG_VERSION,
    displayOrder: entity.displayOrder,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
    legacySource: 'PACKAGE',
  };
}

function requiredParam(request: LambdaRequest, name: string): string {
  const value = request.params?.[name] ?? request.pathParameters?.[name];
  if (typeof value !== 'string' || !value.trim()) {
    throw new BaseError(`${name} is required`, 400, 'VALIDATION_ERROR');
  }
  return value.trim();
}

function readConsistent(request: LambdaRequest): boolean {
  const value = request.params?.consistent ?? request.query?.consistent;
  return value === true || value === 'true';
}

async function optionalCallerVendorId(
  request: LambdaRequest,
): Promise<string | undefined> {
  if (!env.VENDOR_BASE_URL?.trim()) {
    return undefined;
  }
  const authorization = request.event?.headers
    && Object.entries(request.event.headers).find(
      ([key, value]) => key.toLowerCase() === 'authorization' && typeof value === 'string',
    )?.[1];
  if (!authorization) {
    return undefined;
  }
  try {
    const caller = await resolveCallerVendor(request);
    return caller.vendorId;
  } catch {
    return undefined;
  }
}

let service: CatalogOfferingsService | undefined;

export function getCatalogOfferingsService(): CatalogOfferingsService {
  if (!service) {
    service = new CatalogOfferingsService();
  }
  return service;
}
