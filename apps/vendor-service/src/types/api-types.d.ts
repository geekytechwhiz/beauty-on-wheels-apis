/**
 * This file was automatically generated from the OpenAPI specification.
 * DO NOT EDIT DIRECTLY.
 */

export type VendorStatus = 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'INACTIVE' | 'REJECTED';

export type OperationalStatus = 'ONLINE'  

export type  businessType = 'INDIVIDUAL' | 'BUSINESS';

export type VehicleType = 'HATCHBACK' | 'SEDAN' | 'SUV' | 'MUV' | 'LUXURY' | 'BIKE';

export type StaffStatus = 'ACTIVE' | 'INACTIVE';

export type CrewStatus = 'ACTIVE' | 'INACTIVE';

export type DayOfWeek = 'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY';

export type OnboardingSection =
  | 'BUSINESS_INFO'
  | 'COMMUNITIES'
  | 'DOCUMENTS'
  | 'BANK_DETAILS'
  | 'BASELINE_CAPACITY';

export type OnboardingStatus = 'DRAFT' | 'IN_PROGRESS' | 'AWAITING_EMAIL_VERIFICATION' | 'PENDING_REVIEW' | 'CHANGES_REQUESTED' | 'COMPLETED';

export type DocumentType =
  | 'GST_REGISTRATION'
  | 'BUSINESS_REGISTRATION'
  | 'OWNER_IDENTITY'
  | 'COMMERCIAL_INSURANCE';

export type DocumentStatus = 'PENDING_UPLOAD' | 'UPLOADED' | 'VERIFIED' | 'REJECTED';

export type BankAccountType = 'SAVINGS' | 'CURRENT';

export type CapabilityCategory = 'vehicleType' | 'washMethod' | 'serviceType';

export type CommunityCoverageApprovalStatus = 'REQUESTED' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';

export type CommunityCoverageDecisionStatus = 'APPROVED' | 'REJECTED' | 'SUSPENDED';

export interface Address {
  addressLine1: string;
  addressLine2?: string;
  landmark?: string;
  locality?: string;
  city: string;
  district?: string;
  state: string;
  country: string;
  postalCode: string;
}

export interface VendorOnboardingSnapshot {
  location: {
    addressLine1?: string;
    addressLine2?: string;
    landmark?: string;
    locality: string;
    city: string;
    district: string;
    state: string;
    postalCode: string;
    countryCode: string;
  } | null;
  capabilities: {
    vehicleTypes: VehicleType[];
    serviceIds: string[];
    packageIds: string[];
    /** Capability ids. Create requests send these as washMethodIds. */
    washMethods: string[];
  };
  communityCoverage: {
    communityIds: string[];
    communities: Array<{
      communityId: string;
      approvalStatus: CommunityCoverageApprovalStatus;
    }>;
  };
  operatingPreferences: {
    serviceWindowIds: string[];
  };
  /** Null when the partner did not submit indicative capacity. Never a commitment. */
  initialCapacity: {
    activeCrewCount: number;
    indicativeVisitsPerWeek: number;
    capacityKind: 'indicative';
  } | null;
}

export interface GeoLocation {
  latitude: number;
  longitude: number;
}

export interface BusinessInfo {
  businessName: string;
  contactName: string;
  phoneNumber?: string;
  loginPhoneNumber?: string;
  identityId?: string;
  accountProvisioningStatus?: 'PENDING' | 'COMPLETED' | 'FAILED';
  accountProvisionedAt?: string;
  email?: string;
  description?: string;
  gstNumber?: string;
  panNumber?: string;
  profileImageUrl?: string;
   businessType?:  businessType;
}

export interface OwnerDetails { 
  userId: string;
  fullName: string; 
  phoneNumber?: string;
  email?: string;
}

export interface CreateVendorRequest {
  businessInfo: BusinessInfo;
  ownerDetails: OwnerDetails;
}

export interface UpdateVendorRequest {
  businessType?: businessType;
  businessName?: string;
  contactName?: string;
  phoneNumber?: string;
  email?: string;
  description?: string;
  gstNumber?: string;
  panNumber?: string;
  profileImageUrl?: string;
  concent?: boolean;
}

export interface UpdateVendorStatusRequest {
  status: VendorStatus;
  reason?: string;
}

export interface ApproveVendorRequest {
  reason?: string;
}

export interface RejectVendorRequest {
  reason: string;
}

export interface VendorStatusReview {
  previousStatus: VendorStatus;
  newStatus: VendorStatus;
  reviewerUserId: string;
  reason?: string;
  reviewedAt: string;
  correlationId?: string;
}

export interface VendorStatusHistoryEntry extends VendorStatusReview {
  vendorId: string;
}

export interface UpdateOperationalStatusRequest {
  operationalStatus: OperationalStatus;
}

export interface BusinessInfoData {
   businessType:  businessType;
  businessName: string;
  contactName: string;
  phoneNumber: string;
  email?: string;
  description?: string;
  gstNumber?: string;
  panNumber?: string;
  profileImageUrl?: string;
}

export interface OwnerDetailsData {
  userId?: string;
  fullName: string;
  designation?: string;
  phoneNumber?: string;
  email?: string;
}

export interface AddressData {
  addressLine1: string;
  addressLine2?: string;
  landmark?: string;
  city: string;
  state: string;
  country: string;
  postalCode: string;
  geoLocation?: GeoLocation;
}

export interface BranchData {
  branchId?: string;
  name: string;
  phoneNumber?: string;
  email?: string;
  address?: Address;
  geoLocation?: GeoLocation;
  isPrimary?: boolean;
}

export interface DocumentsData {
  documentType: DocumentType;
  fileName: string;
  contentType: string;
  fileSize: number;
}

export interface BankDetailsData {
  accountHolderName: string;
  accountNumber: string;
  ifscCode: string;
  bankName: string;
  branchName?: string;
  accountType?: BankAccountType;
}

export interface BusinessInfoAndOwnerData {
  businessInfo: BusinessInfoData;
  ownerDetails: OwnerDetailsData;
}

export interface ServiceLocationAndCoverageData {
  address: AddressData;
  branch: BranchData;
}

export interface UpdateOnboardingRequest {
  /** Version returned by GET/PATCH onboarding; used for optimistic concurrency. */
  revision: number;
  sections: {
    BUSINESS_INFO?: {
      businessType?: businessType;
      businessName?: string;
      contactName?: string;
      phoneNumber?: string;
      email?: string | null;
      description?: string | null;
      gstNumber?: string | null;
      panNumber?: string | null;
      profileImageUrl?: string | null;
    };
    COMMUNITIES?: {
      communityIds: string[];
    };
    BANK_DETAILS?: {
      accountHolderName?: string;
      accountNumber?: string | null;
      ifscCode?: string | null;
      bankName?: string;
      branchName?: string | null;
      accountType?: BankAccountType | null;
    };
  };
  lastVisitedStep?: OnboardingSection;
}

export interface VendorOwner {
  vendorId: string;
  userId: string;
  fullName?: string;
  designation?: string;
  phoneNumber?: string;
  email?: string;
  createdAt: string;
  updatedAt: string;
}

export interface VendorAddress {
  vendorId: string;
  addressLine1: string;
  addressLine2?: string;
  landmark?: string;
  locality?: string;
  city: string;
  district?: string;
  state: string;
  country: string;
  postalCode: string;
  geoLocation?: GeoLocation;
  createdAt: string;
  updatedAt: string;
}

export interface BankDetails {
  vendorId: string;
  accountHolderName: string;
  accountNumberLast4: string;
  accountNumberMasked: string;
  ifscCode: string;
  bankName: string;
  branchName?: string;
  accountType?: BankAccountType;
  createdAt: string;
  updatedAt: string;
}

export interface VendorBranch {
  branchId: string;
  vendorId: string;
  name: string;
  phoneNumber?: string;
  email?: string;
  address?: Address;
  geoLocation?: GeoLocation;
  isPrimary: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBranchRequest {
  name: string;
  phoneNumber?: string;
  email?: string;
  address?: Address;
  geoLocation?: GeoLocation;
  isPrimary?: boolean;
}

export interface UpdateBranchRequest {
  name?: string;
  phoneNumber?: string;
  email?: string;
  address?: Address;
  geoLocation?: GeoLocation;
  isPrimary?: boolean;
}

export interface VendorDocument {
  documentId: string;
  vendorId: string;
  documentType: DocumentType;
  fileName: string;
  contentType: string;
  fileSize?: number;
  objectKey: string;
  status: DocumentStatus;
  /** Why Carish did not accept the file. Present only while status is REJECTED. */
  reviewComment?: string;
  uploadUrl?: string;
  downloadUrl?: string;
  expiresIn?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDocumentRequest {
  documentType: DocumentType;
  fileName: string;
  contentType: string;
  fileSize: number;
}

export interface UpdateDocumentRequest {
  fileName: string;
}

export interface OnboardingState {
  vendorId: string;
  status: OnboardingStatus;
  currentSection: OnboardingSection;
  completedSections: OnboardingSection[];
}

export interface OnboardingResponse {
  vendorId: string;
  status: OnboardingStatus;
  currentSection: OnboardingSection;
  completedSections: OnboardingSection[];
  applicationId?: string;
  revision: number;
  lastVisitedStep?: OnboardingSection;
  requiredSections?: OnboardingSection[];
  incompleteSections?: OnboardingSection[];
  recommendedNextStep?: OnboardingSection;
  /** Corrections Carish asked for. Present only while status is CHANGES_REQUESTED. */
  changeRequest?: {
    requestedAt: string;
    note?: string;
    issues: Array<{
      issueId: string;
      section: OnboardingSection;
      documentId?: string;
      documentType?: DocumentType;
      message: string;
      status: 'open' | 'updated';
    }>;
  };
  /**
   * GET only (Phase 8.4 G-15). Backend-evaluated steps from submission to taking work.
   * Codes and statuses are camelCase; blocksDashboard marks what gates nextAction.
   */
  operationalRequirements?: {
    operationallyReady: boolean;
    requirements: Array<{
      code:
        | 'applicationSubmitted'
        | 'vendorApproved'
        | 'detailsAccepted'
        | 'platformTermsAccepted'
        | 'communityCoverageApproved'
        | 'eligibleCrew'
        | 'activeCapacityCommitment';
      status: 'complete' | 'pending' | 'blocked' | 'notApplicable';
      blocksDashboard: boolean;
      actor: 'vendor' | 'platform';
    }>;
  };
  sections: {
    BUSINESS_INFO?: BusinessInfoData;
    OWNER_DETAILS?: VendorOwner;
    DOCUMENTS?: VendorDocument[];
    BANK_DETAILS?: BankDetails;
    COMMUNITIES?: Array<{
      communityId: string;
      label?: string;
      approvalStatus?: CommunityCoverageApprovalStatus;
    }>;
    CAPABILITIES?: {
      vehicleTypes: VehicleType[];
      serviceIds: string[];
      packageIds: string[];
      washMethods: string[];
    };
    OPERATING_PREFERENCES?: {
      serviceWindowIds: string[];
    };
    INDICATIVE_CAPACITY?: {
      activeCrewCount: number;
      indicativeVisitsPerWeek: number;
      capacityKind: 'indicative';
    };
    BASELINE_CAPACITY?: Array<{
      communityId: string;
      estimatedCrews?: number;
      estimatedVisitsPerDay?: number;
      serviceWindowNotes?: string;
      notes?: string;
    }>;
  };
}

export interface Vendor {
  vendorId: string;
  /** Present on legacy self-registered vendors only. */
  ownerUserId?: string;
  /** Audit actor for staff-created vendors; not an access grant. */
  createdBy?: string;
   businessType?:  businessType;
  businessName?: string;
  contactName?: string;
  phoneNumber?: string;
  email?: string;
  description?: string;
  profileImageUrl?: string;
  gstNumber?: string;
  panNumber?: string;
  address?: Address;
  geoLocation?: GeoLocation;
  status: VendorStatus;
  operationalStatus: OperationalStatus;
  onboardingStatus: OnboardingStatus;
  currentSection?: OnboardingSection;
  completedSections?: OnboardingSection[];
  applicationId?: string;
  revision?: number;
  detailsAcceptedRevision?: number;
  detailsAcceptedAt?: string;
  communityIds: string[];
  onboarding?: VendorOnboardingSnapshot;
  latestReview?: VendorStatusReview;
  /** Temporary restriction. The vendor stays ACTIVE and paid visits continue. */
  restriction?: VendorRestriction;
  createdAt: string;
  updatedAt: string;
}

export interface VendorRestriction {
  restrictionId: string;
  reason: string;
  restrictedFunctions: Array<'proposalAcceptance' | 'capacityChanges' | 'communityCoverage'>;
  requiredActions: string[];
  imposedAt: string;
}

export type VendorNextAction =
  | 'START_ONBOARDING'
  | 'RESUME_ONBOARDING'
  | 'VIEW_APPLICATION_STATUS'
  | 'OPEN_VENDOR_DASHBOARD'
  | 'COMPLETE_VENDOR_SETUP'
  | 'ACCEPT_VENDOR_DETAILS'
  | 'ACCEPT_PLATFORM_TERMS'
  | 'VIEW_ACCOUNT_STATUS'
  | 'CORRECT_APPLICATION';

export interface VendorMembership {
  role: 'owner' | 'staff';
  staffId?: string;
  permissions: string[];
}

export interface VendorDetailsAcceptance {
  accepted: boolean;
  acceptedRevision?: number;
  acceptedAt?: string;
  profileRevision: number;
}

export interface VendorSelfLookup {
  hasVendor: boolean;
  vendorId?: string;
  status?: VendorStatus | OnboardingStatus;
  onboarding?: {
    currentStep: OnboardingSection;
    completed: boolean;
  };
  nextAction: VendorNextAction;
  /** Present only when hasVendor is true. */
  membership?: VendorMembership;
  /** Owner confirmation of the support-prepared business details. */
  detailsAcceptance?: VendorDetailsAcceptance;
  /** Owner only. Versioned platform terms status; `notConfigured` when no version is published. */
  platformTerms?: PlatformTermsView;
}

export interface PlatformTermsView {
  status: 'notConfigured' | 'acceptanceRequired' | 'accepted';
  enforcement: 'advisory' | 'required';
  current: {
    version: string;
    documentUrl: string;
    documentSha256?: string;
    effectiveFrom?: string;
  } | null;
  accepted: { version: string; acceptedAt?: string } | null;
}

export interface AcceptPlatformTermsRequest {
  version: string;
  documentSha256?: string;
}

export interface VendorResponse {
  data: Vendor;
}

export interface VendorListResponse {
  data: Vendor[];
  pagination?: Pagination;
}

export interface CreateServiceAreaRequest {
  name: string;
  city: string;
  state?: string;
  postalCodes?: string[];
  center?: GeoLocation;
  radiusKm?: number;
  active?: boolean;
}

export interface UpdateServiceAreaRequest {
  name?: string;
  city?: string;
  state?: string;
  postalCodes?: string[];
  center?: GeoLocation;
  radiusKm?: number;
  active?: boolean;
}

export type ServiceArea = CreateServiceAreaRequest & ({
  serviceAreaId: string;
  vendorId: string;
  createdAt: string;
  updatedAt: string;
});

export interface UpdateVendorOperatingHoursRequest {
  serviceWindowIds: string[];
}

export interface VendorOperatingPreferencesSection {
  vendorId: string;
  serviceWindowIds: string[];
  updatedAt: string;
}

export interface CreateStaffRequest {
  name: string;
  phoneNumber: string;
  status?: StaffStatus;
}

export interface UpdateStaffRequest {
  name?: string;
}

export interface Staff {
  staffId: string;
  vendorId: string;
  userId?: string;
  name: string;
  phoneNumber?: string;
  email?: string;
  role?: string;
  status: StaffStatus;
  provisioningStatus?: 'PENDING' | 'COMPLETED' | 'FAILED';
  createdAt: string;
  updatedAt: string;
}

export interface StaffResponse {
  data?: Staff;
}

export interface StaffListResponse {
  data?: Staff[];
  pagination?: Pagination;
}

export interface CreateCrewRequest {
  name: string;
  vanLabel: string;
  /** May be empty: people can join later. */
  staffIds: string[];
  /** Exclusive equipment; teams sharing an item cannot work at the same time. */
  equipmentIds?: string[];
}

export interface UpdateCrewRequest {
  name?: string;
  vanLabel?: string;
  staffIds?: string[];
  equipmentIds?: string[];
  status?: CrewStatus;
  /**
   * Optional manager planning ceiling for this crew. This is not a committed
   * community capacity and does not alter assignment or commitment capacity.
   */
  planningVisitLimit?: number;
  revision?: number;
}

export interface CrewMember {
  staffId: string;
  name?: string;
  status: StaffStatus;
}

export interface Crew {
  crewId: string;
  vendorId: string;
  name: string;
  vanLabel: string;
  staffIds: string[];
  members: CrewMember[];
  /** The team created together with the vendor. */
  isDefault: boolean;
  equipmentIds?: string[];
  status: CrewStatus;
  /**
   * Optional manager planning ceiling for this crew. It is advisory only and
   * intentionally separate from the vendor/community capacity commitments.
   */
  planningVisitLimit?: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface CrewListResponse {
  data?: Crew[];
  pagination?: Pagination;
}

export interface CapabilityDefinition {
  capabilityId: string;
  category: CapabilityCategory;
  code: string;
  name: string;
  label: string;
}

export interface CapabilityCategoryDefinition {
  category: CapabilityCategory;
  label: string;
  items: CapabilityDefinition[];
}

export interface AvailableCapabilities {
  categories: CapabilityCategoryDefinition[];
  vehicleTypes: CapabilityDefinition[];
  washMethods: CapabilityDefinition[];
  serviceTypes: CapabilityDefinition[];
  catalogSources: {
    services: string;
    packages: string;
  };
}

export interface VendorServiceOffering {
  serviceId: string;
  categoryId?: string;
  enabled: boolean;
  priceOverride?: number;
}

export interface VendorPackageOffering {
  packageId: string;
  enabled: boolean;
  priceOverride?: number;
}

export interface VendorCapabilities {
  vendorId: string;
  vehicleTypes: VehicleType[];
  washMethods?: string[];
  serviceTypes?: string[];
  serviceIds: string[];
  packageIds: string[];
  services: VendorServiceOffering[];
  packages: VendorPackageOffering[];
  updatedAt?: string;
}

export interface UpdateVendorCapabilitiesRequest {
  vehicleTypes: VehicleType[];
  washMethods: string[];
  serviceTypes: string[];
  services: VendorServiceOffering[];
  packages: VendorPackageOffering[];
}

export interface VendorCommunityAssignment {
  vendorId: string;
  communityId: string;
  assignedBy: string;
  assignedAt: string;
  status: VendorStatus;
  communityName: string;
  operationalStatus: OperationalStatus;
  approvalStatus: CommunityCoverageApprovalStatus;
}

export interface CommunityCoverageApprovalRequest {
  status: CommunityCoverageDecisionStatus;
  reason?: string;
}

export interface ReplaceVendorCommunitiesRequest {
  communityIds: string[];
}

export interface AddVendorCommunityRequest {
  communityId: string;
}

export interface Pagination {
  nextCursor?: (string) | null;
  hasMore?: boolean;
  /** Null when this response must not be counted as the population. */
  total?: null;
  totalAvailability?: 'unavailable';
  totalReason?: string;
}

export interface Error {
  code: string;
  message: string;
  correlationId?: string;
  details?: ({
    [key: string]: any;
  })[];
}
