import { OnboardingSection, OnboardingStatus, VendorStatus } from '../types/api-types';
import { ONBOARDING_STATUS } from './onboarding';

/** Membership role on GET /vendors/me. Staff is resolved from the staff user index, never a phone match. */
export const VENDOR_MEMBERSHIP_ROLE = {
  OWNER: 'owner',
  STAFF: 'staff',
} as const;

export const VISIT_PERMISSION = {
  VIEW: 'visits:view',
  PUBLISH: 'visits:publish',
  MANAGE: 'visits:manage',
} as const;

export const OWNER_VISIT_PERMISSIONS = [
  VISIT_PERMISSION.VIEW,
  VISIT_PERMISSION.PUBLISH,
  VISIT_PERMISSION.MANAGE,
];

export const STAFF_VISIT_PERMISSIONS = [VISIT_PERMISSION.VIEW];

/** Vendor-scoped capabilities. Names follow the existing `resource:action` registry. */
export const VENDOR_CAPABILITY = {
  STAFF_VIEW: 'staff:view',
  STAFF_MANAGE: 'staff:manage',
  CREW_VIEW: 'crew:view',
  CREW_MANAGE: 'crew:manage',
  COMMUNITY_VIEW: 'communities:view',
  COMMUNITY_MANAGE: 'communities:manage',
} as const;

export type VendorCapability =
  (typeof VENDOR_CAPABILITY)[keyof typeof VENDOR_CAPABILITY];

export const OWNER_WORKSPACE_PERMISSIONS = [
  ...OWNER_VISIT_PERMISSIONS,
  VENDOR_CAPABILITY.STAFF_VIEW,
  VENDOR_CAPABILITY.STAFF_MANAGE,
  VENDOR_CAPABILITY.CREW_VIEW,
  VENDOR_CAPABILITY.CREW_MANAGE,
  VENDOR_CAPABILITY.COMMUNITY_VIEW,
  VENDOR_CAPABILITY.COMMUNITY_MANAGE,
];

export type VendorMembershipRole =
  (typeof VENDOR_MEMBERSHIP_ROLE)[keyof typeof VENDOR_MEMBERSHIP_ROLE];

export const VENDOR_NEXT_ACTION = {
  START_ONBOARDING: 'START_ONBOARDING',
  RESUME_ONBOARDING: 'RESUME_ONBOARDING',
  VIEW_APPLICATION_STATUS: 'VIEW_APPLICATION_STATUS',
  OPEN_VENDOR_DASHBOARD: 'OPEN_VENDOR_DASHBOARD',
  COMPLETE_VENDOR_SETUP: 'COMPLETE_VENDOR_SETUP',
  ACCEPT_VENDOR_DETAILS: 'ACCEPT_VENDOR_DETAILS',
  ACCEPT_PLATFORM_TERMS: 'ACCEPT_PLATFORM_TERMS',
  VIEW_ACCOUNT_STATUS: 'VIEW_ACCOUNT_STATUS',
  CORRECT_APPLICATION: 'CORRECT_APPLICATION',
} as const;

export type VendorNextAction =
  (typeof VENDOR_NEXT_ACTION)[keyof typeof VENDOR_NEXT_ACTION];

const REVIEW_READY = new Set<OnboardingStatus>([
  ONBOARDING_STATUS.PENDING_REVIEW,
  ONBOARDING_STATUS.COMPLETED,
]);

export interface VendorSelfSource {
  vendorId: string;
  status: VendorStatus;
  onboardingStatus: OnboardingStatus;
  currentSection: OnboardingSection;
  revision?: number;
  detailsAcceptedRevision?: number;
  detailsAcceptedAt?: string;
}

export function isDetailsAcceptanceCurrent(
  vendor: Pick<VendorSelfSource, 'revision' | 'detailsAcceptedRevision'>,
): boolean {
  const revision = vendor.revision ?? 0;
  return (
    typeof vendor.detailsAcceptedRevision === 'number'
    && vendor.detailsAcceptedRevision === revision
  );
}

export function toDetailsAcceptance(
  vendor: Pick<VendorSelfSource, 'revision' | 'detailsAcceptedRevision' | 'detailsAcceptedAt'>,
) {
  const profileRevision = vendor.revision ?? 0;
  const accepted = isDetailsAcceptanceCurrent(vendor);
  return {
    accepted,
    ...(typeof vendor.detailsAcceptedRevision === 'number'
      ? { acceptedRevision: vendor.detailsAcceptedRevision }
      : {}),
    ...(vendor.detailsAcceptedAt ? { acceptedAt: vendor.detailsAcceptedAt } : {}),
    profileRevision,
  };
}

/**
 * An approved vendor can open the dashboard once onboarding has reached the
 * same review-ready states required before approval.
 */
export function isOperationallyEligible(
  vendor: Pick<VendorSelfSource, 'status' | 'onboardingStatus'>,
): boolean {
  return vendor.status === 'ACTIVE' && REVIEW_READY.has(vendor.onboardingStatus);
}

export function isOnboardingComplete(status: OnboardingStatus): boolean {
  return REVIEW_READY.has(status);
}

export function resolveVendorNextAction(
  vendor: Pick<
    VendorSelfSource,
    'status' | 'onboardingStatus' | 'revision' | 'detailsAcceptedRevision'
  > | null,
  options: { platformTermsBlocked?: boolean } = {},
): VendorNextAction {
  if (!vendor) {
    return VENDOR_NEXT_ACTION.START_ONBOARDING;
  }

  if (vendor.status === 'REJECTED') {
    return VENDOR_NEXT_ACTION.CORRECT_APPLICATION;
  }

  if (vendor.status === 'SUSPENDED' || vendor.status === 'INACTIVE') {
    return VENDOR_NEXT_ACTION.VIEW_ACCOUNT_STATUS;
  }

  if (vendor.status === 'ACTIVE') {
    if (!isOperationallyEligible(vendor)) {
      return VENDOR_NEXT_ACTION.COMPLETE_VENDOR_SETUP;
    }
    if (!isDetailsAcceptanceCurrent(vendor)) {
      return VENDOR_NEXT_ACTION.ACCEPT_VENDOR_DETAILS;
    }
    if (options.platformTermsBlocked) {
      return VENDOR_NEXT_ACTION.ACCEPT_PLATFORM_TERMS;
    }
    return VENDOR_NEXT_ACTION.OPEN_VENDOR_DASHBOARD;
  }

  if (REVIEW_READY.has(vendor.onboardingStatus)) {
    return VENDOR_NEXT_ACTION.VIEW_APPLICATION_STATUS;
  }

  return VENDOR_NEXT_ACTION.RESUME_ONBOARDING;
}

/**
 * Surface onboarding progress while the application is still pending, and the
 * lifecycle status once the account has been approved or closed.
 */
export function resolveVendorSelfStatus(
  vendor: Pick<VendorSelfSource, 'status' | 'onboardingStatus'>,
): VendorStatus | OnboardingStatus {
  if (vendor.status !== 'PENDING_VERIFICATION') {
    return vendor.status;
  }
  if (vendor.onboardingStatus === ONBOARDING_STATUS.COMPLETED) {
    return ONBOARDING_STATUS.PENDING_REVIEW;
  }
  return vendor.onboardingStatus;
}
