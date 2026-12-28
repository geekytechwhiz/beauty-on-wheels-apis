import { BaseError } from '@api-hub/utils';

import type { VendorDdbItem, VendorRestrictionRecord } from '../types/repository.types';

/**
 * What a temporary restriction can switch off. The account stays ACTIVE: paid visits,
 * crews, staff and settlements continue. Suspension is the separate SUSPENDED status.
 */
export const RESTRICTED_FUNCTION = {
  PROPOSAL_ACCEPTANCE: 'proposalAcceptance',
  CAPACITY_CHANGES: 'capacityChanges',
  COMMUNITY_COVERAGE: 'communityCoverage',
} as const;
export type RestrictedFunction = (typeof RESTRICTED_FUNCTION)[keyof typeof RESTRICTED_FUNCTION];

export const RESTRICTED_FUNCTION_VALUES = Object.values(RESTRICTED_FUNCTION) as [RestrictedFunction, ...RestrictedFunction[]];

/** Vendor-facing restriction. Never names the administrator. */
export function toRestrictionView(record: VendorRestrictionRecord) {
  return {
    restrictionId: record.restrictionId,
    reason: record.reason,
    restrictedFunctions: record.restrictedFunctions,
    requiredActions: record.requiredActions,
    imposedAt: record.imposedAt,
  };
}

/** Refuses a vendor action that Carish has switched off. Administrators are not checked here. */
export function assertFunctionNotRestricted(
  vendor: Pick<VendorDdbItem, 'restriction'>,
  restrictedFunction: RestrictedFunction,
): void {
  if (!vendor.restriction?.restrictedFunctions.includes(restrictedFunction)) return;
  throw new BaseError(
    `Temporarily restricted by Carish: ${vendor.restriction.reason}`,
    403,
    'VENDOR_RESTRICTED',
    [{ code: 'VENDOR_RESTRICTED', field: restrictedFunction, message: vendor.restriction.reason }],
  );
}
