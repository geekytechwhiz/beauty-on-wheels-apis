import type { CapacityQuoteOccurrence, EntitlementPolicy } from '@api-hub/event-platform';

import type { PlanBillingPeriod, PlanIncludedService, PlanVisitWindow, VisitDay } from './customer-plan.types';

/** A schedule that was feasible when asked. Holds no capacity. */
export interface PlanQuoteRecord {
  quoteId: string;
  customerId: string;
  offeringId: string;
  packageName: string;
  packageVersion: number;
  vendorId: string;
  vehicleId: string;
  vehicleType: string;
  communityId: string;
  visitWindow: PlanVisitWindow;
  preferredServiceDay?: VisitDay;
  preferredServiceDays?: VisitDay[];
  /** Included services as configured when quoted. Absent on quotes made before it was stored. */
  services?: Array<Pick<PlanIncludedService, 'name' | 'serviceKey' | 'visitsPerPeriod' | 'recurrence'>>;
  autoRenew: boolean;
  totalMinor: number;
  currency: string;
  billingPeriod: PlanBillingPeriod;
  timezone: string;
  startDate: string;
  billingCycles: Array<{ billingCycle: number; startDate: string; endDateExclusive: string }>;
  occurrences: CapacityQuoteOccurrence[];
  createdAt: string;
  /** ISO time after which the quote cannot create a plan. */
  validUntil: string;
  /** Set when a plan consumed the quote. */
  planId?: string;
}

export interface PlanQuoteDdbItem extends PlanQuoteRecord {
  PK: string;
  SK: string;
  entityType: 'CustomerPlanQuote';
  /** Epoch seconds, table TTL. */
  expiresAt: number;
}

export interface PlanQuoteVisit {
  sequence: number;
  serviceKey: string;
  serviceDate: string;
  durationMinutes: number;
}

export interface PlanQuoteEntitlement {
  serviceKey: string;
  name: string;
  /** `everyOccurrence`: every configured service day of the billing cycle. `fixedPerBillingCycle`: a set number of visits. */
  entitlementPolicy: EntitlementPolicy;
  /** Visits in the cycle this purchase pays for. */
  visitsInBillingCycle: number;
  /** Set when the service follows a weekday rule. `everyWeeks` 2 means alternate weeks. */
  recurrence?: { visitsPerWeek: number; everyWeeks: number };
}

/** Customer view: no vendor, crew or pool identity. */
export interface PlanQuoteResponse {
  quoteId: string;
  offeringId: string;
  packageVersion: number;
  communityId: string;
  vehicleId: string;
  vehicleType: string;
  visitWindow: PlanVisitWindow;
  preferredServiceDay?: VisitDay;
  /** Days the schedule uses: the customer's choice, or the ones found for them. */
  preferredServiceDays?: VisitDay[];
  /** What this purchase includes, per service. */
  entitlements: PlanQuoteEntitlement[];
  autoRenew: boolean;
  /** Whole rupees, same as expectedPrice.totalMinor on plan creation. */
  totalMinor: number;
  currency: string;
  billingPeriod: PlanBillingPeriod;
  timezone: string;
  /** The cycle this purchase pays for. */
  billingCycle: { startDate: string; endDateExclusive: string };
  schedule: PlanQuoteVisit[];
  /** Later cycles of an auto-renewing plan. Planned, not paid for by this purchase. */
  renewalPreview: Array<{ billingCycle: number; startDate: string; endDateExclusive: string; schedule: PlanQuoteVisit[] }>;
  availabilityStatus: 'available';
  reservationRequired: true;
  expiresAt: string;
}
