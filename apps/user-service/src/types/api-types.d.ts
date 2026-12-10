/**
 * Runtime JSON contracts for the user service.
 * Enum values are camelCase.
 */

export type UserStatus = 'active' | 'inactive' | 'suspended';
export type AddressType = 'home' | 'work' | 'business';
export type CommunityStatus = 'active' | 'inactive';
export type CommunityAccessType =
  | 'APARTMENT_COMPLEX'
  | 'GATED_COMMUNITY'
  | 'VILLA_COMMUNITY'
  | 'INDEPENDENT_HOUSES'
  | 'MIXED_RESIDENTIAL';
export type CommunityLeadSource =
  | 'FIELD_SCOUTING'
  | 'REFERRAL'
  | 'ASSOCIATION_OUTREACH'
  | 'INBOUND_ENQUIRY'
  | 'OTHER';

export interface PhoneLookupResult {
  id: string;
  phone: string;
  status: UserStatus;
}

export interface User {
  id: string;
  status: UserStatus;
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  profileImage?: string;
}

export interface CustomerProfileUpdate {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string | null;
  profileImage?: string;
  status?: UserStatus;
  preferredLanguage?: string;
  loyaltyPoints?: number;
}

export interface CustomerProfile {
  userId: string;
  status: UserStatus;
  communityIds: string[];
  createdAt: string;
  updatedAt: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  profileImage?: string;
  preferredLanguage?: string;
  loyaltyPoints?: number;
  defaultAddressId?: string;
}

export interface AddressRequest {
  type?: AddressType;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
  isDefault?: boolean;
  communityId?: string;
  /** Customer-provided parking/bay label. This is separate from address line2. */
  parkingSlotNumber?: string;
}

export interface Address {
  id: string;
  userId: string;
  type: AddressType;
  line1: string;
  communityId: string;
  city: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  line2?: string;
  state?: string;
  postalCode?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
  parkingSlotNumber?: string;
}

export interface AddressListResponse {
  items: Address[];
}

export interface OperationalPreferencesUpdate {
  whatsapp: boolean;
  sms: boolean;
  email: boolean;
  push: boolean;
  language?: string;
  timezone?: string;
}

export interface OperationalPreferences {
  userId: string;
  whatsapp: boolean;
  sms: boolean;
  email: boolean;
  push: boolean;
  language?: string;
  timezone?: string;
  updatedAt?: string;
}

export interface CommunityCreate {
  name: string;
  code?: string;
  accessType: CommunityAccessType;
  locality: string;
  localityId?: string;
  city: string;
  cityId?: string;
  postalCode: string;
  streetAddress?: string;
  contactPersonName: string;
  contactPersonTitle: string;
  contactPhone: string;
  contactEmail?: string;
  totalResidentialUnits: number;
  estimatedVehicleCount: number;
  leadSource: CommunityLeadSource;
  intakeNotes?: string;
}

export interface CommunityUpdate {
  name?: string;
  code?: string;
  city?: string;
  cityId?: string;
  locality?: string;
  localityId?: string;
  postalCode?: string;
  accessType?: CommunityAccessType;
  streetAddress?: string;
  contactPersonName?: string;
  contactPersonTitle?: string;
  contactPhone?: string;
  contactEmail?: string;
  totalResidentialUnits?: number;
  estimatedVehicleCount?: number;
  leadSource?: CommunityLeadSource;
  intakeNotes?: string;
  status?: CommunityStatus;
}

export interface Community {
  communityId: string;
  name: string;
  status: CommunityStatus;
  createdAt: string;
  updatedAt: string;
  code?: string;
  city?: string;
  cityId?: string;
  locality?: string;
  localityId?: string;
  postalCode?: string;
  accessType?: CommunityAccessType;
  streetAddress?: string;
  contactPersonName?: string;
  contactPersonTitle?: string;
  contactPhone?: string;
  contactEmail?: string;
  totalResidentialUnits?: number;
  estimatedVehicleCount?: number;
  leadSource?: CommunityLeadSource;
  intakeNotes?: string;
}

/** The non-sensitive representation used for onboarding search. */
export interface CommunityDirectoryItem {
  communityId: string;
  name: string;
  city?: string;
  cityId?: string;
  locality?: string;
  localityId?: string;
  postalCode?: string;
  accessType?: CommunityAccessType;
}

export interface CommunityListResponse {
  items: Array<Community | CommunityDirectoryItem>;
  pagination: {
    nextCursor: string | null;
    hasMore: boolean;
    /** Null because a filtered page is not the community population. */
    total: null;
    totalAvailability: 'unavailable';
    totalReason: string;
  };
}

export interface CustomerCommunitiesUpdate {
  communityIds: string[];
}

export interface CustomerCommunities {
  userId: string;
  communityIds: string[];
}

export interface SupportTicketCreate {
  category: 'BOOKING' | 'PAYMENT' | 'ACCOUNT';
  bookingId?: string;
  message: string;
}

export interface SupportTicket {
  ticketId: string;
  userId: string;
  status: 'OPEN';
  category: 'BOOKING' | 'PAYMENT' | 'ACCOUNT';
  message: string;
  bookingId?: string;
  submittedAt: string;
}
