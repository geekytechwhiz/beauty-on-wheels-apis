export const RENEWAL_STATUS = {
  /** Reserved, not yet payable. */
  SCHEDULED: 'scheduled',
  /** Payable from `opensAt` until `payBy`. */
  DUE: 'due',
  PAID: 'paid',
  /** Not paid in time, or auto-renewal was turned off; the capacity was given back. */
  RELEASED: 'released',
} as const;
export type RenewalStatus = (typeof RENEWAL_STATUS)[keyof typeof RENEWAL_STATUS];

/** What a renewal costs. Only the originally purchased price is supported. */
export const RENEWAL_PRICE_POLICY = {
  PURCHASED_PRICE: 'purchasedPrice',
} as const;
export type RenewalPricePolicy = (typeof RENEWAL_PRICE_POLICY)[keyof typeof RENEWAL_PRICE_POLICY];

export interface PlanBillingCycle {
  billingCycle: number;
  startDate: string;
  endDateExclusive: string;
  /** Visits reserved per service. Kept on plans whose visits are created as their date comes near. */
  visitsByService?: Record<string, number>;
}

/** One renewal of a V2 plan. PK CUSTOMER_PLAN#{planId}  SK RENEWAL#{cycle}. Deterministic, so it cannot be created twice. */
export interface PlanRenewalRecord {
  planId: string;
  customerId: string;
  billingCycle: number;
  cycleStartDate: string;
  cycleEndDateExclusive: string;
  status: RenewalStatus;
  opensAt: string;
  /** End of the grace period; unpaid capacity is given back after it. */
  payBy: string;
  /** Catalog integer amount (whole rupees), fixed when the renewal is scheduled. */
  amountMinor: number;
  currency: string;
  activeAttemptId?: string;
  paidAttemptId?: string;
  /** When the scheduled worker must look at this renewal. Drives a sparse index. */
  nextActionAt?: string;
  failures?: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** Pending work: reserve further cycles for a plan. PK CUSTOMER_PLAN#{planId}  SK RENEWAL_HORIZON. */
export interface PlanRenewalHorizonRecord {
  planId: string;
  nextActionAt: string;
  /** Changes each time the work is asked for again, so finishing old work never drops newer work. */
  token: string;
  failures?: number;
  updatedAt: string;
}

/** Customer view of the next renewal. */
export interface PlanRenewalResponse {
  billingCycle: number;
  cycleStartDate: string;
  cycleEndDateExclusive: string;
  status: RenewalStatus;
  opensAt: string;
  payBy: string;
  amountMinor: number;
  currency: string;
  /** True while POST /customer-plans/{planId}/payments accepts this renewal. */
  payable: boolean;
}
