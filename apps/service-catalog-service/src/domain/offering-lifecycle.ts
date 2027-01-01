/**
 * Catalog offering type and lifecycle.
 * `offeringType` is a product/catalog code (SCREAMING_SNAKE).
 * Lifecycle status values are camelCase on the wire and in DynamoDB.
 */


export const OFFERING_TYPE = {
  PACKAGE: 'PACKAGE',
  SERVICE: 'SERVICE',
} as const;

export type OfferingType = (typeof OFFERING_TYPE)[keyof typeof OFFERING_TYPE];

/** Currently supported create/update types. SERVICE is reserved for a future shape. */
export const SUPPORTED_OFFERING_TYPES = [OFFERING_TYPE.PACKAGE] as const;

export const OFFERING_STATUS = {
  DRAFT: 'draft',
  PUBLISHED: 'published',
  PAUSED: 'paused',
  ARCHIVED: 'archived',
} as const;

export type OfferingLifecycleStatus =
  (typeof OFFERING_STATUS)[keyof typeof OFFERING_STATUS];

export const BILLING_PERIOD = {
  ONE_TIME: 'oneTime',
  WEEKLY: 'weekly',
  MONTHLY: 'monthly',
  YEARLY: 'yearly',
} as const;

export type BillingPeriod = (typeof BILLING_PERIOD)[keyof typeof BILLING_PERIOD];

export const DEFAULT_OFFERING_CURRENCY = 'INR';

export function isOfferingArchived(status: OfferingLifecycleStatus): boolean {
  return status === OFFERING_STATUS.ARCHIVED;
}
