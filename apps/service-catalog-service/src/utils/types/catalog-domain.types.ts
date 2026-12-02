/**
 * Catalog Service — Internal DynamoDB entity interfaces.
 * These are the raw items stored in and retrieved from DynamoDB.
 * Never expose these outside the repository layer.
 */

export type EntityType =
    | 'CATEGORY'
    | 'SERVICE'
    | 'ADDON'
    | 'PACKAGE'
    | 'PACKAGE_ITEM'
    | 'OFFERING'
    | 'OFFERING_LOOKUP'
    | 'SERVICE_LOOKUP'
    | 'SERVICE_VEHICLE'
    | 'ADDON_LOOKUP'
    | 'OfferingCommunity'
    | 'ServiceCreateIdempotency'
    | 'AddonSuggestion'
    | 'AddonSuggestionLookup'
    | 'AddonSuggestionIdempotency'
    | 'AddonSuggestionReviewIdempotency';

export interface CatalogBaseEntity {
    /** DynamoDB partition key */
    PK: string;
    /** DynamoDB sort key */
    SK: string;
    /** Entity type discriminator — used by LSI3 */
    entityType: EntityType;
    /** LSI1 sort key — display order */
    LSI1SK?: string;
    /** LSI2 sort key — active status */
    LSI2SK?: string;
    /** LSI3 sort key — entity type prefix */
    LSI3SK?: string;
    /** LSI4 sort key — vehicle type (service only) */
    LSI4SK?: string;
    /** LSI5 sort key — duration (service / addon) */
    LSI5SK?: string;
    /** GSI1 pk — normalised lowercase name */
    GSI1PK?: string;
    /** GSI1 sk — entity type discriminator (`TYPE#<entityType>`) */
    GSI1SK?: string;
    /** GSI2 pk — `VENDOR#<vendorId>` for vendor-owned catalog rows */
    GSI2PK?: string;
    /** GSI2 sk — `SERVICE#`, `PACKAGE#`, or `ADDON#` prefix */
    GSI2SK?: string;
    /**
     * Sparse community index. Set only on an OfferingCommunity row while the
     * service is active, the mapping is operationally active, and approval
     * is approved.
     */
    GSI3PK?: string;
    GSI3SK?: string;
    createdAt: string;
    updatedAt: string;
    /** Soft-delete flag */
    deletedAt?: string;
}

export interface CategoryEntity extends CatalogBaseEntity {
    entityType: 'CATEGORY';
    categoryId: string;
    name: string;
    description?: string;
    displayOrder: number;
    active: boolean;
}

/**
 * Price and duration for one vehicle type on a service offering.
 * Vehicle type codes come from the shared vehicle-type registry.
 */
/**
 * Price and duration for one vehicle type.
 *
 * For PACKAGE offerings, `durationMinutes` is the total package duration across
 * visits in the billing period for that vehicle (e.g. weekly total). It is not
 * guaranteed to equal a single visit; per-visit duration lives on
 * `includedServices[].durationMinutes`.
 */
export interface VehiclePricing {
    vehicleType: string;
    price: number;
    durationMinutes: number;
}

export interface ServiceEntity extends CatalogBaseEntity {
    entityType: 'SERVICE';
    vendorId: string;
    categoryId: string;
    serviceId: string;
    name: string;
    description?: string;
    /**
     * Authoritative per-vehicle price and duration.
     * Absent on records written before vehicle pricing. Readers synthesize it
     * from basePrice, durationMinutes, and vehicleTypes.
     */
    vehiclePricing?: VehiclePricing[];
    /**
     * Shortest configured duration. Kept so LSI5 and older clients still have
     * one number. The selected vehicle's duration is on vehiclePricing.
     */
    durationMinutes: number;
    /** Derived from vehiclePricing. Kept for applicability rows and older clients. */
    vehicleTypes: string[];
    /**
     * Lowest configured price. Kept for older clients and unfiltered discovery.
     * Pricing uses the selected vehiclePricing entry, not this field.
     */
    basePrice: number;
    displayOrder: number;
    active: boolean;
    /** Server-owned catalog input version for price and booking eligibility. */
    version?: number;
    /** Liters one booking uses. Absent when the service does not declare water use. */
    waterLiters?: number;
    /** Absent when the service does not declare that it needs water. */
    requiresWater?: boolean;
    /** Absent when the service does not declare that it needs vendor equipment. */
    requiresVendorEquipment?: boolean;
}

export interface AddonEntity extends CatalogBaseEntity {
    entityType: 'ADDON';
    vendorId: string;
    categoryId: string;
    serviceId: string;
    addonId: string;
    name: string;
    description?: string;
    price: number;
    durationMinutes: number;
    /** Server-owned catalog input version for add-on price and active state. */
    version?: number;
    displayOrder: number;
    active: boolean;
}

export interface PackageEntity extends CatalogBaseEntity {
    entityType: 'PACKAGE';
    vendorId: string;
    packageId: string;
    name: string;
    description?: string;
    discountedPrice: number;
    active: boolean;
    /** Server-owned catalog input version for package price, active state, and composition. */
    version?: number;
    displayOrder: number;
}

/**
 * Inline service description embedded on a PACKAGE offering.
 * Not a separate SERVICE row — providers do not create linked service ids.
 *
 * `durationMinutes` is the duration of a single visit of this included service.
 */
export interface IncludedServiceDescription {
    name: string;
    description?: string;
    categoryId: string;
    tags?: string[];
    /** Stable entitlement identity when set; unique within the offering. */
    serviceKey?: string;
    visitsPerPeriod: number;
    /** Duration of one visit of this included service (not the package total). */
    durationMinutes: number;
}

/**
 * Package-defined preferred visit window. Selection is a preference for the
 * provider to coordinate against — not a confirmed availability slot.
 */
export interface OfferingVisitWindow {
    visitWindowId: string;
    label: string;
    /** When true, the preference is any time during the day; omit start/end. */
    allDay?: boolean;
    /** Local HH:mm bound when not all-day. */
    startTime?: string;
    /** Local HH:mm bound when not all-day. */
    endTime?: string;
    /** Service weekdays for dated visit materialization. */
    preferredDays?: Array<'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN'>;
    /** IANA timezone for civil service dates. */
    timezone?: string;
}

/**
 * Unified catalog offering. PACKAGE is the supported type; SERVICE is reserved.
 * Prices are integer minor units with an explicit currency.
 */
export interface OfferingEntity extends CatalogBaseEntity {
    entityType: 'OFFERING';
    offeringId: string;
    offeringType: 'PACKAGE' | 'SERVICE';
    vendorId: string;
    /** Primary category for discovery indexes (first included service category). */
    categoryId: string;
    name: string;
    description?: string;
    billingPeriod: 'oneTime' | 'weekly' | 'monthly' | 'yearly';
    /**
     * Optional package validity in days (e.g. purchase window for oneTime packages).
     * Optional metadata for recurring billing periods.
     */
    validityDays?: number;
    currency: string;
    /**
     * Per-vehicle final customer price (integer minor units) and package-total
     * duration for the billing period. See VehiclePricing docs.
     */
    vehiclePricing: VehiclePricing[];
    vehicleTypes: string[];
    /** Lowest configured minor-unit price (discovery / legacy helpers). */
    basePrice: number;
    /** Shortest configured vehicle package-total duration (discovery helper). */
    durationMinutes: number;
    includedServices: IncludedServiceDescription[];
    /**
     * Package-defined preferred visit windows. Absent or empty means the
     * provider coordinates windows outside the catalog contract.
     */
    visitWindows?: OfferingVisitWindow[];
    status: 'draft' | 'published' | 'paused' | 'archived';
    /** True when status is published — kept for discovery eligibility helpers. */
    active: boolean;
    version: number;
    displayOrder: number;
}

export interface OfferingLookupEntity extends CatalogBaseEntity {
    entityType: 'OFFERING_LOOKUP';
    offeringId: string;
    vendorId: string;
    categoryId: string;
    offeringType: 'PACKAGE' | 'SERVICE';
    status: 'draft' | 'published' | 'paused' | 'archived';
    active: boolean;
}

export const OFFERING_COMMUNITY_STATUS = {
    ACTIVE: 'active',
    INACTIVE: 'inactive',
} as const;

export type OfferingCommunityStatus =
    (typeof OFFERING_COMMUNITY_STATUS)[keyof typeof OFFERING_COMMUNITY_STATUS];

export const OFFERING_COMMUNITY_APPROVAL = {
    PENDING: 'pending',
    APPROVED: 'approved',
    REJECTED: 'rejected',
} as const;

export type OfferingCommunityApprovalStatus =
    (typeof OFFERING_COMMUNITY_APPROVAL)[keyof typeof OFFERING_COMMUNITY_APPROVAL];

/**
 * One community relationship for a vendor service.
 * `serviceId` stays the offering id. This row does not replace the SERVICE item.
 * `approvalStatus` and `status` are independent: active + pending is stored
 * but is not discoverable or bookable.
 * Records written before approval existed omit `approvalStatus`. Readers treat
 * that absence as pending and do not invent an approval.
 */
export interface OfferingCommunityEntity extends CatalogBaseEntity {
    entityType: 'OfferingCommunity';
    vendorId: string;
    categoryId: string;
    serviceId: string;
    communityId: string;
    status: OfferingCommunityStatus;
    approvalStatus?: OfferingCommunityApprovalStatus;
    /** Set when an admin or automatic approval records a decision. */
    approvalUpdatedAt?: string;
    approvalUpdatedBy?: string;
    /** Copied from the service so the community index can drop without rewriting status. */
    serviceActive: boolean;
    version: number;
}

export interface ServiceCreateIdempotencyEntity {
    PK: string;
    SK: string;
    entityType: 'ServiceCreateIdempotency';
    vendorId: string;
    serviceId: string;
    categoryId: string;
    idempotencyKey: string;
    createdAt: string;
}

export interface ServiceLookupEntity extends CatalogBaseEntity {
    entityType: 'SERVICE_LOOKUP';
    vendorId: string;
    categoryId: string;
    serviceId: string;
    active: boolean;
}

export interface ServiceVehicleEntity extends CatalogBaseEntity {
    entityType: 'SERVICE_VEHICLE';
    categoryId: string;
    serviceId: string;
    vehicleType: string;
    active: boolean;
}

export interface AddonLookupEntity extends CatalogBaseEntity {
    entityType: 'ADDON_LOOKUP';
    vendorId: string;
    categoryId: string;
    serviceId: string;
    addonId: string;
    active: boolean;
}

export interface PackageItemEntity extends CatalogBaseEntity {
    entityType: 'PACKAGE_ITEM';
    packageId: string;
    /** Either serviceId or addonId depending on item type */
    refId: string;
    itemType: 'SERVICE' | 'ADDON';
}
