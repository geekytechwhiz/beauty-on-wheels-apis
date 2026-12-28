import { OPEN_ENDED_SUPPLY_DATE, type VendorCommitmentSupply } from '@api-hub/event-platform';
import { BaseError, ValidationError } from '@api-hub/utils';

import { DayOfWeek } from '../types/api-types';
import {
  CAPACITY_COMMITMENT_STATUS,
  CapacityCommitmentDdbItem,
  CapacityCommitmentStatus,
  packageScopeOfferingId,
} from './capacity-commitment';
import { CrewMinuteCommitment, isWorkforceCommitment } from './commitment-supply';
import {
  CapacityChangeKind,
  CapacityException,
  CommitmentSupplyState,
  CrewCapacityTerms,
  CrewScheduleOverride,
  TimeInterval,
  validateCrewCapacityTerms,
} from './crew-capacity';

/**
 * Attributes this feature adds to a CapacityCommitment row. They are optional so rows
 * written by the capacity-proposals accept path stay valid.
 */
export type ChangeAwareCommitment = CapacityCommitmentDdbItem & {
  pendingChangeRequestId?: string;
  previousQuantity?: number;
  lastChangeRequestId?: string;
  /** Set when an approved reduction chose BLOCK_SALES. Selling code must honour it. */
  salesBlocked?: boolean;
};

export const CAPACITY_CHANGE_STATUS = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;

export type CapacityChangeStatus =
  (typeof CAPACITY_CHANGE_STATUS)[keyof typeof CAPACITY_CHANGE_STATUS];

export const COVERAGE_DECISIONS = ['COVERED_ELSEWHERE', 'BLOCK_SALES', 'REJECT'] as const;
export type CoverageDecision = (typeof COVERAGE_DECISIONS)[number];

export interface ReplacementCoverageDecision {
  decision: CoverageDecision;
  note?: string;
}

export interface CapacityChangeHistoryEntry {
  at: string;
  actorId: string;
  actorRole: 'VENDOR' | 'ADMIN';
  action: 'REQUESTED' | 'APPROVED' | 'REJECTED';
  note?: string;
}

/** Commitment statuses a change request may start from. */
export const CHANGEABLE_COMMITMENT_STATUSES: readonly CapacityCommitmentStatus[] = [
  CAPACITY_COMMITMENT_STATUS.ACTIVE,
  CAPACITY_COMMITMENT_STATUS.REDUCED,
];

/**
 * Patch of crew-minute terms. Omitted fields keep their current value; arrays replace
 * the current array. Timezone, unit and effectiveFrom are fixed for a commitment.
 */
export interface CapacityTermsChange {
  crewIds?: string[];
  workingDays?: DayOfWeek[];
  workingIntervals?: TimeInterval[];
  breakIntervals?: TimeInterval[];
  crewSchedules?: CrewScheduleOverride[];
  exceptions?: CapacityException[];
  supportedOfferingIds?: string[];
  operationalBufferPercent?: number;
}

export interface CapacityChangeRequestDdbItem {
  PK: string;
  SK: string;
  GSI1PK: string;
  GSI1SK: string;
  requestId: string;
  vendorId: string;
  commitmentId: string;
  /** Commitment quantity when the request was filed. */
  currentQuantity: number;
  /** Equals currentQuantity when the request does not change the legacy quantity. */
  requestedQuantity: number;
  /** Crew-minute commitments only. */
  requestedTerms?: CapacityTermsChange;
  /** Crew-minute commitments only: new effectiveTo (extend or shorten validity). */
  requestedEffectiveTo?: string;
  /** Cancel the commitment. Never combined with other changes. */
  cancel?: boolean;
  /** commitmentVersion the request was filed against (crew-minute commitments). */
  commitmentVersionAtRequest?: number;
  /** Classification when filed; recomputed against the live commitment on approval. */
  changeKinds?: CapacityChangeKind[];
  reducesSupply?: boolean;
  reason: string;
  status: CapacityChangeStatus;
  /** Restored onto the commitment if the request is rejected. */
  commitmentStatusBefore: CapacityCommitmentStatus;
  createdBy: string;
  replacementCoverageDecision?: ReplacementCoverageDecision;
  /** Sold quantity read when the decision was made. */
  soldQuantityAtDecision?: number;
  /** Period-claimed quantity read when the decision was made. */
  claimedQuantityAtDecision?: number;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  history: CapacityChangeHistoryEntry[];
  version: number;
  createdAt: string;
  updatedAt: string;
  entityType: 'CapacityChangeRequest';
}

export type CapacityChangeRequestResponse = Omit<
  CapacityChangeRequestDdbItem,
  'PK' | 'SK' | 'GSI1PK' | 'GSI1SK' | 'entityType' | 'version' | 'requestedEffectiveTo'
> & { requestedEffectiveTo?: string | null };

export const capacityChangeKeys = {
  pk: (vendorId: string) => `VENDOR#${vendorId}`,
  sk: (requestId: string) => `CAPACITY_CHANGE#${requestId}`,
  skPrefix: () => 'CAPACITY_CHANGE#',
  lookupPk: (requestId: string) => `CAPACITY_CHANGE#${requestId}`,
  lookupSk: () => 'LOOKUP',
  gsi1Pk: () => 'CAPACITY_CHANGE',
  gsi1Sk: (status: string, createdAt: string, requestId: string) => `STATUS#${status}#${createdAt}#${requestId}`,
  idempotencyPk: (vendorId: string, key: string) => `IDEMPOTENCY#CAPACITY_CHANGE#${vendorId}#${key}`,
  idempotencySk: () => 'RECORD',
};

export function toChangeResponse(item: CapacityChangeRequestDdbItem): CapacityChangeRequestResponse {
  const {
    PK: _pk, SK: _sk, GSI1PK: _g1pk, GSI1SK: _g1sk, entityType: _type, version: _version,
    ...response
  } = item;
  return response.requestedEffectiveTo === OPEN_ENDED_SUPPLY_DATE ? { ...response, requestedEffectiveTo: null } : response;
}

export interface ApprovalOutcome {
  newQuantity: number;
  newStatus: CapacityCommitmentStatus;
  /** True when the admin chose BLOCK_SALES to stop selling against a reduced commitment. */
  salesBlocked: boolean;
  decision?: ReplacementCoverageDecision;
}

function refusal(code: string, message: string): BaseError {
  return new BaseError(message, 409, code, [{ field: 'replacementCoverageDecision', message }], { retryable: false });
}

/**
 * Obligation check for approving a change. Never reduces silently:
 * when the new quantity is below what is already sold, an explicit
 * replacementCoverageDecision of COVERED_ELSEWHERE or BLOCK_SALES is required.
 * REJECT is never an approval; the admin must call the reject route instead.
 */
export function evaluateApproval(input: {
  currentQuantity: number;
  requestedQuantity: number;
  reservedSoldQuantity: number;
  decision?: ReplacementCoverageDecision;
}): ApprovalOutcome {
  const { currentQuantity, requestedQuantity, reservedSoldQuantity, decision } = input;
  if (decision?.decision === 'REJECT') {
    throw refusal(
      'REPLACEMENT_COVERAGE_REJECTED',
      'Decision REJECT refuses the reduction. Use the reject route to close this request.',
    );
  }
  const belowSold = reservedSoldQuantity > requestedQuantity;
  if (belowSold && !decision) {
    throw refusal(
      'REPLACEMENT_COVERAGE_REQUIRED',
      `${reservedSoldQuantity} already sold exceeds the requested ${requestedQuantity}. `
      + 'Provide replacementCoverageDecision COVERED_ELSEWHERE or BLOCK_SALES, or reject the request.',
    );
  }
  return {
    newQuantity: requestedQuantity,
    newStatus: requestedQuantity < currentQuantity
      ? CAPACITY_COMMITMENT_STATUS.REDUCED
      : CAPACITY_COMMITMENT_STATUS.ACTIVE,
    salesBlocked: belowSold && decision?.decision === 'BLOCK_SALES',
    ...(belowSold && decision ? { decision } : {}),
  };
}

/** Terms a team's coverage or membership decides; a change request cannot override them. */
const COVERAGE_OWNED_TERMS = ['crewIds', 'workingDays', 'workingIntervals', 'crewSchedules'] as const;

export function assertChangeAllowed(
  commitment: CrewMinuteCommitment,
  change: { requestedTerms?: CapacityTermsChange; requestedEffectiveTo?: string },
): void {
  if (!isWorkforceCommitment(commitment)) {
    if (change.requestedEffectiveTo === OPEN_ENDED_SUPPLY_DATE) {
      throw new ValidationError('Only workforce-based commitments can run until discontinued', [
        { code: 'END_DATE_REQUIRED', field: 'requestedEffectiveTo', message: 'Send an end date' },
      ]);
    }
    return;
  }
  const field = COVERAGE_OWNED_TERMS.find((item) => change.requestedTerms?.[item] !== undefined);
  if (field) {
    throw new ValidationError('Days, hours and team are changed on the team coverage', [
      { code: 'CHANGE_TEAM_COVERAGE', field: `requestedTerms.${field}`, message: `Update coverage ${commitment.capacityTerms.workforce.coverageId}` },
    ]);
  }
}

/** Proposed crew-minute supply after applying a change to the live commitment. Validated. */
export function proposedSupplyState(
  commitment: CrewMinuteCommitment,
  change: { requestedTerms?: CapacityTermsChange; requestedEffectiveTo?: string; requestedQuantity: number },
): CommitmentSupplyState & { terms: CrewCapacityTerms & { crewIds: string[] } } {
  const patch = change.requestedTerms ?? {};
  const merged: CrewCapacityTerms = { ...commitment.capacityTerms };
  for (const [field, value] of Object.entries(patch)) {
    if (value !== undefined) (merged as unknown as Record<string, unknown>)[field] = value;
  }
  // crewCount described the original request; the assigned crews are the commitment.
  delete merged.crewCount;
  if (!merged.crewSchedules?.length) delete merged.crewSchedules;
  if (!merged.exceptions?.length) delete merged.exceptions;
  if (merged.workforce) merged.workforce = { ...merged.workforce, maxVisitsPerDay: Math.max(1, change.requestedQuantity) };

  const effectiveFrom = commitment.window.startDate;
  const effectiveTo = change.requestedEffectiveTo ?? commitment.window.endDate;
  const terms = validateCrewCapacityTerms(merged, { effectiveFrom, effectiveTo }, { requireCrews: true });
  const primary = packageScopeOfferingId(commitment.scope);
  if (primary && !terms.supportedOfferingIds.includes(primary)) {
    throw new ValidationError('The primary offering cannot be removed from a commitment', [{
      code: 'PRIMARY_OFFERING_REQUIRED',
      field: 'requestedTerms.supportedOfferingIds',
      message: `${primary} is the commitment's sales scope and must stay supported`,
    }]);
  }
  return {
    terms: terms as CrewCapacityTerms & { crewIds: string[] },
    effectiveFrom,
    effectiveTo,
    quantity: change.requestedQuantity,
  };
}

export function currentSupplyState(commitment: CrewMinuteCommitment): CommitmentSupplyState {
  return {
    terms: commitment.capacityTerms,
    effectiveFrom: commitment.window.startDate,
    effectiveTo: commitment.window.endDate,
    quantity: commitment.quantity,
  };
}

/** Paid or held demand the platform has already accepted against a commitment. */
export interface CommitmentObligations {
  /** Legacy daily-pool debits (holdSoldCapacity / reserveSoldCapacity with daily slots). */
  reservedSoldQuantity: number;
  /** Legacy period claims (plan eligibility). */
  claimedPeriodQuantity: number;
}

/**
 * Decides whether a supply reduction (or cancellation) puts accepted obligations at
 * risk: legacy counters on the commitment, and for crew-minute supply the visits held and
 * sold in Availability.
 */
export interface SupplyReductionValidator {
  obligationsAtRisk(input: {
    commitment: CapacityCommitmentDdbItem;
    obligations: CommitmentObligations;
    reducesSupply: boolean;
    cancel: boolean;
    requestedQuantity: number;
    /** Crew-minute commitments: the supply that would be published. */
    proposedSupply?: VendorCommitmentSupply;
  }): Promise<boolean>;
}

export const legacyObligationValidator: SupplyReductionValidator = {
  async obligationsAtRisk({ obligations, reducesSupply, cancel, requestedQuantity }) {
    const held = obligations.reservedSoldQuantity > 0 || obligations.claimedPeriodQuantity > 0;
    return ((reducesSupply || cancel) && held) || obligations.reservedSoldQuantity > requestedQuantity;
  },
};

export function reductionValidatorWithInventory(
  inventory: { reservationsAtRisk(proposedSupply: VendorCommitmentSupply): Promise<boolean> },
): SupplyReductionValidator {
  return {
    async obligationsAtRisk(input) {
      if (await legacyObligationValidator.obligationsAtRisk(input)) return true;
      if (!input.proposedSupply || !(input.reducesSupply || input.cancel)) return false;
      return inventory.reservationsAtRisk(input.proposedSupply);
    },
  };
}

export function obligationsOf(commitment: CapacityCommitmentDdbItem): CommitmentObligations {
  return {
    reservedSoldQuantity: commitment.reservedSoldQuantity ?? 0,
    claimedPeriodQuantity: commitment.claimedPeriodQuantity ?? 0,
  };
}

/**
 * Approval gate for crew-minute changes and cancellations. Same rule as
 * evaluateApproval: obligations at risk need an explicit COVERED_ELSEWHERE or
 * BLOCK_SALES decision; REJECT is never an approval.
 */
export function evaluateSupplyApproval(input: {
  atRisk: boolean;
  decision?: ReplacementCoverageDecision;
}): { salesBlocked: boolean; decision?: ReplacementCoverageDecision } {
  if (input.decision?.decision === 'REJECT') {
    throw refusal(
      'REPLACEMENT_COVERAGE_REJECTED',
      'Decision REJECT refuses the reduction. Use the reject route to close this request.',
    );
  }
  if (input.atRisk && !input.decision) {
    throw refusal(
      'REPLACEMENT_COVERAGE_REQUIRED',
      'This change reduces supply that already has sold or claimed obligations. '
      + 'Provide replacementCoverageDecision COVERED_ELSEWHERE or BLOCK_SALES, or reject the request.',
    );
  }
  return {
    salesBlocked: input.atRisk && input.decision?.decision === 'BLOCK_SALES',
    ...(input.atRisk && input.decision ? { decision: input.decision } : {}),
  };
}
