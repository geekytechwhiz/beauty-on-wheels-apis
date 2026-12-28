import { ValidationError } from '@api-hub/utils';

import {
  CAPACITY_HOLDING_STATUSES,
  CapacityCommitmentDdbItem,
} from '../domain/capacity-commitment';
import { isCrewMinuteCommitment, isWorkforceCommitment } from '../domain/commitment-supply';
import {
  CrewCapacityTerms,
  CrewOccupancy,
  assertNoCrewAssignmentConflicts,
} from '../domain/crew-capacity';
import {
  CapabilitiesRepository,
  getCapabilitiesRepository,
} from '../repositories/capabilities.repository';
import { crewUnitOccupancies, isOccupying } from '../domain/team-coverage';
import { findOccupancyConflicts } from '../domain/team-overlap';
import { assertNoTeamConflicts, overlapState } from '../domain/workforce-planning';
import { CrewRepository, getCrewRepository } from '../repositories/crew.repository';
import { StaffRepository, getStaffRepository } from '../repositories/staff.repository';
import { WorkforceRepository, getWorkforceRepository } from '../repositories/workforce.repository';

/** Same rule as scheduling availability. Services that need more people state it in their requiredWorkers. */
export const MIN_ACTIVE_CREW_MEMBERS = 1;

function rejected(code: string, field: string, message: string): ValidationError {
  return new ValidationError(message, [{ code, field, message }]);
}

/**
 * Resource checks for crew-minute commitments. Reads only the vendor partition
 * (crews, staff, capabilities); the conflicting-write guard is the vendor ledger
 * version plus per-crew ACTIVE condition checks in the commit transaction.
 */
export class CrewSupplyGuard {
  constructor(
    private readonly crewRepository: CrewRepository = getCrewRepository(),
    private readonly staffRepository: StaffRepository = getStaffRepository(),
    private readonly capabilitiesRepository: CapabilitiesRepository = getCapabilitiesRepository(),
    private readonly workforceRepository: Pick<WorkforceRepository, 'listCoverages' | 'loadState'> = getWorkforceRepository(),
  ) {}

  /** A crew committed as one unit may not clash with recurring team coverage or its people. */
  async assertClearOfTeamCoverage(
    candidate: Pick<CapacityCommitmentDdbItem, 'commitmentId' | 'communityId' | 'vendorId' | 'window' | 'capacityTerms' | 'schemaVersion' | 'status'>,
    today: string,
  ): Promise<void> {
    const coverages = await this.workforceRepository.listCoverages(candidate.vendorId);
    if (!coverages.some(isOccupying)) return;
    const state = await this.workforceRepository.loadState(candidate.vendorId);
    // Clashes between two crew-unit commitments have their own check and error code.
    const overlap = overlapState({ ...state, commitments: [] }, today);
    assertNoTeamConflicts(crewUnitOccupancies(candidate as CapacityCommitmentDdbItem)
      .flatMap((occupancy) => findOccupancyConflicts(occupancy, overlap)));
  }

  /** Every crew exists on this vendor, is ACTIVE, and has enough ACTIVE members. */
  async assertCrewsAssignable(vendorId: string, crewIds: readonly string[]): Promise<void> {
    const [crews, staff] = await Promise.all([
      this.crewRepository.listAllCrews(vendorId),
      this.staffRepository.listAllStaff(vendorId),
    ]);
    const activeStaff = new Set(staff.filter((member) => member.status === 'ACTIVE').map((member) => member.staffId));
    for (const crewId of crewIds) {
      const crew = crews.find((item) => item.crewId === crewId);
      if (!crew) {
        throw rejected('CREW_NOT_FOUND', 'crewIds', `Crew ${crewId} does not belong to this vendor`);
      }
      if (crew.status !== 'ACTIVE') {
        throw rejected('CREW_NOT_ACTIVE', 'crewIds', `Crew ${crewId} is not ACTIVE`);
      }
      const members = (crew.staffIds ?? []).filter((staffId) => activeStaff.has(staffId)).length;
      if (members < MIN_ACTIVE_CREW_MEMBERS) {
        throw rejected(
          'CREW_UNDERSTAFFED',
          'crewIds',
          `Crew ${crewId} has no active members`,
        );
      }
    }
  }

  /**
   * Offerings must be enabled in the vendor's capabilities. Crews carry no
   * capability data, so the vendor's enabled packages stand in for crew capability.
   * Fail-closed when capabilities are missing.
   */
  async assertOfferingsSupported(vendorId: string, offeringIds: readonly string[]): Promise<void> {
    const capabilities = await this.capabilitiesRepository.getCapabilities(vendorId);
    const enabled = new Set(
      capabilities?.packages
        ? capabilities.packages.filter((item) => item.enabled).map((item) => item.packageId)
        : capabilities?.packageIds ?? [],
    );
    const missing = offeringIds.filter((offeringId) => !enabled.has(offeringId));
    if (missing.length > 0) {
      throw rejected(
        'OFFERING_NOT_SUPPORTED',
        'supportedOfferingIds',
        `Vendor has not enabled offering(s): ${missing.join(', ')}`,
      );
    }
  }
}

/** Crew time held by a commitment, or null for legacy rows and statuses that hold nothing. */
export function crewOccupancyOf(item: CapacityCommitmentDdbItem): CrewOccupancy | null {
  if (!isCrewMinuteCommitment(item) || isWorkforceCommitment(item) || !CAPACITY_HOLDING_STATUSES.includes(item.status)) {
    return null;
  }
  return {
    commitmentId: item.commitmentId,
    communityId: item.communityId,
    effectiveFrom: item.window.startDate,
    effectiveTo: item.window.endDate,
    terms: item.capacityTerms,
  };
}

export function assertCrewsFree(
  candidate: {
    commitmentId: string;
    communityId: string;
    effectiveFrom: string;
    effectiveTo: string;
    terms: CrewCapacityTerms;
  },
  commitments: readonly CapacityCommitmentDdbItem[],
): void {
  const existing = commitments
    .map(crewOccupancyOf)
    .filter((item): item is CrewOccupancy => item !== null);
  assertNoCrewAssignmentConflicts(candidate, existing);
}

let guard: CrewSupplyGuard;

export function getCrewSupplyGuard() {
  if (!guard) {
    guard = new CrewSupplyGuard();
  }
  return guard;
}
