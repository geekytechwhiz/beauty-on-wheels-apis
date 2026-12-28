import { CrewDdbItem, StaffDdbItem, VendorCommunityDdbItem, VendorDdbItem } from '../types/repository.types';
import { CAPACITY_COMMITMENT_STATUS } from './capacity-commitment';
import { isCoverageApproved } from './community';
import {
  PLATFORM_TERMS_ENFORCEMENT,
  PLATFORM_TERMS_STATUS,
  PlatformTermsConfig,
  platformTermsStatus,
} from './platform-terms';
import { toSchedulingCrew } from './scheduling-crew';
import { isDetailsAcceptanceCurrent, isOnboardingComplete } from './vendor-self';

/**
 * Backend-evaluated steps between registration and taking work (Phase 8.4 G-15).
 * Mobile renders this list instead of re-deriving readiness from raw records.
 */
export const OPERATIONAL_REQUIREMENT = {
  APPLICATION_SUBMITTED: 'applicationSubmitted',
  VENDOR_APPROVED: 'vendorApproved',
  DETAILS_ACCEPTED: 'detailsAccepted',
  PLATFORM_TERMS_ACCEPTED: 'platformTermsAccepted',
  COMMUNITY_COVERAGE_APPROVED: 'communityCoverageApproved',
  ELIGIBLE_CREW: 'eligibleCrew',
  ACTIVE_CAPACITY_COMMITMENT: 'activeCapacityCommitment',
} as const;

export type OperationalRequirementCode =
  (typeof OPERATIONAL_REQUIREMENT)[keyof typeof OPERATIONAL_REQUIREMENT];

export const OPERATIONAL_REQUIREMENT_STATUS = {
  COMPLETE: 'complete',
  PENDING: 'pending',
  /** Cannot progress until an account-level decision changes (rejected, suspended, inactive). */
  BLOCKED: 'blocked',
  NOT_APPLICABLE: 'notApplicable',
} as const;

export type OperationalRequirementStatus =
  (typeof OPERATIONAL_REQUIREMENT_STATUS)[keyof typeof OPERATIONAL_REQUIREMENT_STATUS];

/** Who must act next on a pending requirement. */
export const REQUIREMENT_ACTOR = {
  VENDOR: 'vendor',
  PLATFORM: 'platform',
} as const;

export type RequirementActor = (typeof REQUIREMENT_ACTOR)[keyof typeof REQUIREMENT_ACTOR];

export interface OperationalRequirement {
  code: OperationalRequirementCode;
  status: OperationalRequirementStatus;
  /** True when the requirement gates the vendor dashboard (nextAction). */
  blocksDashboard: boolean;
  actor: RequirementActor;
}

export interface OperationalRequirementsView {
  /** Every requirement is complete or notApplicable. */
  operationallyReady: boolean;
  requirements: OperationalRequirement[];
}

interface CommitmentLike {
  entityType?: string;
  status?: string;
  salesBlocked?: boolean;
}

const LIVE_COMMITMENT = new Set<string>([
  CAPACITY_COMMITMENT_STATUS.ACTIVE,
  CAPACITY_COMMITMENT_STATUS.CHANGE_PENDING,
  CAPACITY_COMMITMENT_STATUS.REDUCED,
]);

const CLOSED_ACCOUNT = new Set<string>(['REJECTED', 'SUSPENDED', 'INACTIVE']);

export function evaluateOperationalRequirements(input: {
  profile: VendorDdbItem;
  communities: VendorCommunityDdbItem[];
  /** Raw items from the vendor partition; crews, staff and commitments are picked by entityType. */
  partitionItems: ReadonlyArray<{ entityType?: string }>;
  platformTerms: PlatformTermsConfig;
}): OperationalRequirementsView {
  const { profile } = input;
  const active = profile.status === 'ACTIVE';
  const closed = CLOSED_ACCOUNT.has(profile.status);
  const { COMPLETE, PENDING, BLOCKED, NOT_APPLICABLE } = OPERATIONAL_REQUIREMENT_STATUS;

  const staffById = new Map<string, StaffDdbItem>();
  const crews: CrewDdbItem[] = [];
  const commitments: CommitmentLike[] = [];
  for (const item of input.partitionItems) {
    if (item.entityType === 'Staff') {
      const staff = item as StaffDdbItem;
      staffById.set(staff.staffId, staff);
    } else if (item.entityType === 'Crew') {
      crews.push(item as CrewDdbItem);
    } else if (item.entityType === 'CapacityCommitment') {
      commitments.push(item as CommitmentLike);
    }
  }

  const submitted = active || isOnboardingComplete(profile.onboardingStatus);
  const termsStatus = platformTermsStatus(input.platformTerms, profile);
  const termsEnforced = input.platformTerms.enforcement === PLATFORM_TERMS_ENFORCEMENT.REQUIRED;
  const afterApproval = (done: boolean): OperationalRequirementStatus =>
    closed ? BLOCKED : !active ? NOT_APPLICABLE : done ? COMPLETE : PENDING;

  const requirements: OperationalRequirement[] = [
    {
      code: OPERATIONAL_REQUIREMENT.APPLICATION_SUBMITTED,
      status: submitted ? COMPLETE : PENDING,
      blocksDashboard: true,
      actor: REQUIREMENT_ACTOR.VENDOR,
    },
    {
      code: OPERATIONAL_REQUIREMENT.VENDOR_APPROVED,
      status: active ? COMPLETE : closed ? BLOCKED : PENDING,
      blocksDashboard: true,
      actor: REQUIREMENT_ACTOR.PLATFORM,
    },
    {
      code: OPERATIONAL_REQUIREMENT.DETAILS_ACCEPTED,
      status: afterApproval(isDetailsAcceptanceCurrent(profile)),
      blocksDashboard: true,
      actor: REQUIREMENT_ACTOR.VENDOR,
    },
    {
      code: OPERATIONAL_REQUIREMENT.PLATFORM_TERMS_ACCEPTED,
      status: termsStatus === PLATFORM_TERMS_STATUS.NOT_CONFIGURED
        ? NOT_APPLICABLE
        : afterApproval(termsStatus === PLATFORM_TERMS_STATUS.ACCEPTED),
      blocksDashboard: termsEnforced && termsStatus !== PLATFORM_TERMS_STATUS.NOT_CONFIGURED,
      actor: REQUIREMENT_ACTOR.VENDOR,
    },
    {
      code: OPERATIONAL_REQUIREMENT.COMMUNITY_COVERAGE_APPROVED,
      status: afterApproval(input.communities.some((item) => isCoverageApproved(item))),
      blocksDashboard: false,
      actor: REQUIREMENT_ACTOR.PLATFORM,
    },
    {
      code: OPERATIONAL_REQUIREMENT.ELIGIBLE_CREW,
      status: afterApproval(
        crews.some((crew) => toSchedulingCrew(crew, staffById).availabilityStatus === 'AVAILABLE'),
      ),
      blocksDashboard: false,
      actor: REQUIREMENT_ACTOR.VENDOR,
    },
    {
      code: OPERATIONAL_REQUIREMENT.ACTIVE_CAPACITY_COMMITMENT,
      status: afterApproval(
        commitments.some((item) => LIVE_COMMITMENT.has(item.status ?? '') && !item.salesBlocked),
      ),
      blocksDashboard: false,
      actor: REQUIREMENT_ACTOR.VENDOR,
    },
  ];

  return {
    operationallyReady: requirements.every((item) => item.status === COMPLETE || item.status === NOT_APPLICABLE),
    requirements,
  };
}
