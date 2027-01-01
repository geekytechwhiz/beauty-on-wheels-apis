export const CHANNEL = {
  WHATSAPP: 'whatsapp',
} as const;

export type Channel = (typeof CHANNEL)[keyof typeof CHANNEL];

export const CONVERSATION_STATE = {
  WELCOME: 'welcome',
  MAIN_MENU: 'mainMenu',
  BROWSE_CATEGORY: 'browseCategory',
  SELECT_SERVICE: 'selectService',
  SELECT_PROVIDER: 'selectProvider',
  SELECT_VEHICLE: 'selectVehicle',
  SELECT_DATE: 'selectDate',
  SELECT_SLOT: 'selectSlot',
  PRICE_REVIEW: 'priceReview',
  COUPON: 'coupon',
  BOOKING_REVIEW: 'bookingReview',
  BOOKING_CONFIRMATION: 'bookingConfirmation',
  PAYMENT_PENDING: 'paymentPending',
  BOOKED: 'booked',
  MY_BOOKINGS: 'myBookings',
  BOOKING_DETAILS: 'bookingDetails',
  CANCEL_BOOKING: 'cancelBooking',
  HELP: 'help',
  ERROR: 'error',
  EXPIRED: 'expired',
} as const;

export type ConversationState = (typeof CONVERSATION_STATE)[keyof typeof CONVERSATION_STATE];

export interface Category {
  id: string;
  name: string;
  description?: string;
  displayOrder?: number;
  active?: boolean;
}

export interface CatalogService {
  id: string;
  categoryId?: string;
  name: string;
  description?: string;
  durationMinutes?: number;
  vehicleTypes?: string[];
  basePrice?: number;
  active?: boolean;
}

export interface Vehicle {
  id: string;
  userId?: string;
  registrationNumber: string;
  vehicleType: string;
  brand?: string;
  model?: string;
}

export interface VendorSummary {
  vendorId: string;
  businessName?: string;
  status?: string;
  operationalStatus?: string;
}

export interface Slot {
  id: string;
  vendorId?: string;
  date?: string;
  startTime: string;
  endTime?: string;
  available?: number;
  status?: string;
}

export interface PriceBreakdown {
  subtotal?: number;
  discount?: number;
  tax?: number;
  convenienceFee?: number;
  total: number;
  currency?: string;
  appliedCoupons?: string[];
}

export interface CouponValidation {
  valid: boolean;
  reason?: string;
}

export interface Booking {
  id: string;
  customerId?: string;
  vendorId?: string;
  vehicleId?: string;
  serviceIds?: string[];
  bookingDate?: string;
  slotId?: string;
  totalAmount?: number;
  paymentStatus?: 'PENDING' | 'PAID' | 'REFUNDED';
  bookingStatus?: string;
}

export interface ConversationContext {
  categoryId?: string;
  serviceId?: string;
  vendorId?: string;
  vehicleId?: string;
  date?: string;
  slotId?: string;
  couponCode?: string;
  price?: PriceBreakdown;
  bookingId?: string;
}

export interface ConversationRecord {
  conversationId: string;
  channel: Channel;
  channelUserId: string;
  customerId?: string;
  state: ConversationState;
  context: ConversationContext;
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
  version: number;
  activeBookingId?: string;
  bookingClaim?: string;
  bookingClaimExpiresAt?: number;
  lastMessageId?: string;
}

export interface ChannelIdentity {
  channel: Channel;
  channelUserId: string;
  phoneNumber: string;
  customerId?: string;
  profileName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MarketingConsent {
  channel: Channel;
  channelUserId: string;
  optedIn: boolean;
  updatedAt: string;
}

/** Normalized outbound delivery lifecycle. Values are camelCase on the wire. */
export const DELIVERY_STATUS = {
  QUEUED: 'queued',
  SUBMITTED: 'submitted',
  SENT: 'sent',
  DELIVERED: 'delivered',
  READ: 'read',
  FAILED: 'failed',
} as const;

export type DeliveryStatus = (typeof DELIVERY_STATUS)[keyof typeof DELIVERY_STATUS];

export interface OutboundDeliveryRecord {
  notificationId: string;
  whatsappMessageId?: string;
  status: DeliveryStatus;
  purpose?: string;
  templateKey?: string;
  notificationType?: string;
  originalNotificationType?: string;
  originalTemplateName?: string;
  resolvedTemplateName?: string;
  integrationTestMode?: boolean;
  ruleCode?: string;
  businessEntityId?: string;
  recipientMasked?: string;
  correlationId?: string;
  idempotencyKey?: string;
  metaErrorCode?: string | number;
  metaErrorTitle?: string;
  metaErrorMessage?: string;
  attemptCount?: number;
  sentAt?: string;
  deliveredAt?: string;
  readAt?: string;
  failedAt?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: number;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  notificationId: string;
  whatsappMessageId?: string;
  status: DeliveryStatus;
  createdAt: string;
  expiresAt: number;
}

export type BookingClaimStatus = 'claimed' | 'exists' | 'inProgress';

export interface BookingClaimResult {
  status: BookingClaimStatus;
  record: ConversationRecord;
}
