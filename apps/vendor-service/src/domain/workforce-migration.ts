import type { DayOfWeek } from '../types/api-types';
import type { CrewDdbItem } from '../types/repository.types';
import { CrewMapper } from '../mappers/crew.mapper';
import { CAPACITY_HOLDING_STATUSES } from './capacity-commitment';
import { isCrewMinuteCommitment, isWorkforceCommitment } from './commitment-supply';
import type { WorkforceState } from './team-coverage';
import { findTeamChangeConflicts } from './team-overlap';
import { teamMembers, type TeamMember } from './workforce';
import { overlapState } from './workforce-planning';

/**
 * Prepares vendors that existed before workforce-based capacity.
 *
 * Written: one default team per vendor and effective-dated membership on every team.
 * Reported only: commitments sold per crew. Turning one into a workforce commitment changes
 * inventory that may already be sold, so operations re-issue it as a workforce proposal; the
 * report names the team, community, days and hours that proposal needs.
 */

export const MIGRATION_EXCEPTION = {
  /** The team has no active member, so it adds no capacity. */
  TEAM_WITHOUT_ACTIVE_MEMBERS: 'teamWithoutActiveMembers',
  /** A team lists a person who has no staff record or is inactive. */
  UNKNOWN_OR_INACTIVE_MEMBER: 'unknownOrInactiveMember',
  /** Two existing commitments already ask for the same team or person at the same time. */
  EXISTING_DOUBLE_BOOKING: 'existingDoubleBooking',
  /** Served by several crews: a workforce commitment has one team. */
  COMMITMENT_WITH_SEVERAL_CREWS: 'commitmentWithSeveralCrews',
  /** Slot-unit commitment from before crew minutes; hours per crew are unknown. */
  COMMITMENT_WITHOUT_CREW_TERMS: 'commitmentWithoutCrewTerms',
} as const;
export type MigrationExceptionCode = (typeof MIGRATION_EXCEPTION)[keyof typeof MIGRATION_EXCEPTION];

export interface MigrationException {
  code: MigrationExceptionCode;
  teamId?: string;
  staffIds?: string[];
  commitmentIds?: string[];
  detail: string;
}

/** Attributes the migration sets on an existing team. None of them existed before, so removing them restores the row. */
export interface TeamChange {
  teamId: string;
  expectedRevision: number;
  set: { members?: TeamMember[]; isDefault?: true };
}

export interface ReissueCandidate {
  commitmentId: string;
  teamId: string;
  communityId: string;
  offeringId: string | null;
  daysOfWeek: DayOfWeek[] | null;
  startTime: string;
  endTime: string;
  effectiveFrom: string;
  effectiveTo: string;
}

export interface VendorMigrationPlan {
  vendorId: string;
  createDefaultTeam: CrewDdbItem | null;
  teamChanges: TeamChange[];
  reissueCandidates: ReissueCandidate[];
  exceptions: MigrationException[];
}

export type VendorMigrationInput = Pick<WorkforceState, 'teams' | 'staff' | 'commitments' | 'coverages' | 'settings'> & {
  vendorId: string;
  createdAt: string;
};

function defaultCandidate(teams: readonly CrewDdbItem[]): CrewDdbItem | undefined {
  return teams
    .filter((team) => team.status === 'ACTIVE')
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.crewId.localeCompare(right.crewId))[0];
}

/** Pure and repeatable: a migrated vendor yields no writes. */
export function planVendorMigration(input: VendorMigrationInput, today: string): VendorMigrationPlan {
  const hasDefault = input.teams.some((team) => team.isDefault === true);
  const promoted = hasDefault ? undefined : defaultCandidate(input.teams);
  const teamChanges = input.teams.flatMap((team): TeamChange[] => {
    const set: TeamChange['set'] = {
      ...(team.members ? {} : { members: teamMembers(team) }),
      ...(team === promoted ? { isDefault: true as const } : {}),
    };
    return Object.keys(set).length > 0 ? [{ teamId: team.crewId, expectedRevision: team.revision, set }] : [];
  });

  const exceptions: MigrationException[] = [];
  for (const team of input.teams.filter((item) => item.status === 'ACTIVE')) {
    const current = teamMembers(team).filter((member) => member.effectiveTo === null || member.effectiveTo >= today);
    const missing = current.filter((member) => input.staff.get(member.staffId)?.status !== 'ACTIVE').map((member) => member.staffId);
    if (missing.length > 0) {
      exceptions.push({
        code: MIGRATION_EXCEPTION.UNKNOWN_OR_INACTIVE_MEMBER,
        teamId: team.crewId,
        staffIds: missing,
        detail: `${missing.length} member(s) of the team have no active staff record`,
      });
    }
    if (current.length === missing.length) {
      exceptions.push({ code: MIGRATION_EXCEPTION.TEAM_WITHOUT_ACTIVE_MEMBERS, teamId: team.crewId, detail: 'Add active members before planning work' });
    }
  }

  const reissueCandidates: ReissueCandidate[] = [];
  const holding = input.commitments.filter((item) => (
    CAPACITY_HOLDING_STATUSES.includes(item.status) && item.window.endDate >= today && !isWorkforceCommitment(item)
  ));
  for (const commitment of holding) {
    if (!isCrewMinuteCommitment(commitment)) {
      exceptions.push({
        code: MIGRATION_EXCEPTION.COMMITMENT_WITHOUT_CREW_TERMS,
        commitmentIds: [commitment.commitmentId],
        detail: 'Slot-unit commitment; issue a new workforce proposal',
      });
      continue;
    }
    if (commitment.capacityTerms.crewIds.length !== 1) {
      exceptions.push({
        code: MIGRATION_EXCEPTION.COMMITMENT_WITH_SEVERAL_CREWS,
        commitmentIds: [commitment.commitmentId],
        detail: `Served by ${commitment.capacityTerms.crewIds.length} crews; issue one workforce proposal per team`,
      });
      continue;
    }
    reissueCandidates.push({
      commitmentId: commitment.commitmentId,
      teamId: commitment.capacityTerms.crewIds[0],
      communityId: commitment.communityId,
      offeringId: commitment.scope.offeringId ?? null,
      daysOfWeek: commitment.window.daysOfWeek ?? null,
      startTime: commitment.window.dailyWindow.startTime,
      endTime: commitment.window.dailyWindow.endTime,
      effectiveFrom: commitment.window.startDate,
      effectiveTo: commitment.window.endDate,
    });
  }

  const conflicts = findTeamChangeConflicts(
    input.teams.map((team) => team.crewId),
    overlapState({ ...input, ledgerVersion: 0, vendorStatus: null, approvedCommunityIds: new Set<string>() }, today),
  );
  for (const conflict of conflicts) {
    exceptions.push({
      code: MIGRATION_EXCEPTION.EXISTING_DOUBLE_BOOKING,
      ...(conflict.teamId ? { teamId: conflict.teamId } : {}),
      ...(conflict.coverageId ? { commitmentIds: [conflict.coverageId] } : {}),
      staffIds: conflict.resources.filter((item) => item.type === 'staff').map((item) => item.id),
      detail: `${conflict.code}: ${conflict.message}`,
    });
  }

  return {
    vendorId: input.vendorId,
    createDefaultTeam: input.teams.length === 0 || (!hasDefault && !promoted) ? CrewMapper.defaultTeam(input.vendorId, input.createdAt) : null,
    teamChanges,
    reissueCandidates,
    exceptions,
  };
}
