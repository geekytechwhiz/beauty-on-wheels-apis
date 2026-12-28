import { ConflictError } from '@api-hub/utils';

import type { CrewDdbItem, StaffDdbItem } from '../types/repository.types';
import { buildSupplyRecords, type WorkforceCommitment } from './commitment-supply';
import {
  CAPACITY_CHANGE_KIND,
  boundedRange,
  calculateCommittedCapacity,
  validateCrewCapacityTerms,
  type CapacityChangeKind,
  type CrewCapacityTerms,
  type TimeInterval,
} from './crew-capacity';
import {
  TEAM_COVERAGE_STATUS,
  demandOf,
  findCommittedShortfall,
  findReusableCoverage,
  coverageOccupancy,
  guaranteedDayCapacity,
  holdingWorkforceCommitments,
  occupanciesOf,
  overlapTeams,
  patternDates,
  workforceTerms,
  type CoverageTerms,
  type TeamCoverageDdbItem,
  type WorkforceState,
} from './team-coverage';
import {
  TEAM_CONFLICT,
  findOccupancyConflicts,
  findTeamChangeConflicts,
  type OverlapState,
  type TeamConflict,
} from './team-overlap';
import { commitmentMembers, teamMembers, type VisitWorkload } from './workforce';

/** Placeholder id while a coverage is only being evaluated. */
const CANDIDATE_COVERAGE_ID = '#candidate';

export interface CoverageRequest {
  terms: CoverageTerms;
  offeringIds: string[];
  /** Omitted = coverage only, without a commercial commitment. */
  visitsPerDay?: number;
  workload?: VisitWorkload;
  operationalBufferPercent?: number;
  breakIntervals?: TimeInterval[];
}

export interface TeamEvaluation {
  teamId: string;
  teamName: string;
  isDefault: boolean;
  eligible: boolean;
  /** Existing coverage that would be reused instead of creating one. */
  reusableCoverageId?: string;
  /** Capacity on the weakest served day, all commitments of the team ignored. Null when nobody works. */
  capacity: {
    date: string;
    availableMembers: number;
    plannedMinutes: number;
    theoreticalVisits: number | null;
    executableVisits: number | null;
  } | null;
  /** Visits per day already committed for the same team at overlapping hours. */
  committedVisitsPerDay: number;
  committedMinutesPerDay: number;
  conflicts: TeamConflict[];
}

export function overlapState(state: WorkforceState, today: string): OverlapState {
  return {
    occupancies: occupanciesOf(state),
    teams: overlapTeams(state.teams),
    staff: state.staff,
    settings: state.settings,
    today,
  };
}

export function assertNoTeamConflicts(conflicts: readonly TeamConflict[]): void {
  if (conflicts.length === 0) return;
  throw new ConflictError(conflicts[0].message, conflicts.map((conflict) => ({ field: 'teamId', ...conflict })));
}

function overlapsWindow(terms: CoverageTerms, commitment: WorkforceCommitment): boolean {
  const [interval] = commitment.capacityTerms.workingIntervals;
  return interval.startTime < terms.endTime
    && terms.startTime < interval.endTime
    && commitment.capacityTerms.workingDays.some((day) => terms.daysOfWeek.includes(day));
}

/** Can this team take the requested coverage, and the requested visits on top of its commitments? */
export function evaluateTeam(team: CrewDdbItem, request: CoverageRequest, state: WorkforceState, today: string): TeamEvaluation {
  const { terms } = request;
  const reusable = findReusableCoverage(state.coverages, team.crewId, terms);
  const conflicts: TeamConflict[] = reusable
    ? []
    : findOccupancyConflicts(
      coverageOccupancy({ ...terms, coverageId: CANDIDATE_COVERAGE_ID, teamId: team.crewId }),
      overlapState(state, today),
    );

  const to = terms.effectiveTo ?? boundedRange({ effectiveFrom: terms.effectiveFrom, effectiveTo: '9999-12-31' }).effectiveTo;
  const dates = patternDates({ from: terms.effectiveFrom, to, team, today });
  const candidate = workforceTerms({
    coverage: { ...terms, coverageId: reusable?.coverageId ?? CANDIDATE_COVERAGE_ID },
    team,
    staff: state.staff,
    offeringIds: request.offeringIds,
    operationalBufferPercent: request.operationalBufferPercent ?? 100 - state.settings.utilizationPercent,
    breakIntervals: request.breakIntervals,
    maxVisitsPerDay: request.visitsPerDay ?? null,
    workload: request.workload,
    today,
  });
  const capacity = guaranteedDayCapacity(candidate, dates, request.workload);
  const base = { teamId: team.crewId, communityId: terms.communityId, resources: [{ type: 'team' as const, id: team.crewId }] };
  const requiredWorkers = request.workload?.requiredWorkers ?? 1;
  if (!capacity || capacity.availableMembers < requiredWorkers || capacity.executableVisits === 0) {
    conflicts.push({
      ...base,
      code: TEAM_CONFLICT.INSUFFICIENT_WORKFORCE,
      message: capacity && capacity.availableMembers > 0
        ? `Only ${capacity.availableMembers} eligible team member(s) work on ${capacity.date}; one visit needs ${requiredWorkers} for ${request.workload?.visitDurationMinutes ?? 0} minutes`
        : `No eligible team member works these hours${capacity ? ` on ${capacity.date}` : ''}`,
      ...(capacity ? { date: capacity.date, availableMinutes: capacity.plannedMinutes } : {}),
    });
  }

  const others = holdingWorkforceCommitments(state.commitments, today)
    .filter((item) => item.capacityTerms.workforce.teamId === team.crewId && item.communityId === terms.communityId);
  const overlapping = others.filter((item) => overlapsWindow(terms, item));
  if (request.workload && request.visitsPerDay && capacity?.executableVisits) {
    const shortfall = findCommittedShortfall([
      ...others.map(demandOf).filter((demand): demand is NonNullable<typeof demand> => demand !== null),
      {
        commitmentId: CANDIDATE_COVERAGE_ID,
        terms: candidate,
        effectiveFrom: terms.effectiveFrom,
        effectiveTo: terms.effectiveTo ?? '9999-12-31',
        visitsPerDay: request.visitsPerDay,
        workload: request.workload,
      },
    ], dates);
    if (shortfall) {
      conflicts.push({
        ...base,
        code: TEAM_CONFLICT.COMMITTED_CAPACITY_SHORTFALL,
        message: `On ${shortfall.date} ${shortfall.unplacedVisits} of the committed visits do not fit into the team's ${shortfall.availableMinutes} planned minutes`,
        date: shortfall.date,
        requiredMinutes: shortfall.requiredMinutes,
        availableMinutes: shortfall.availableMinutes,
      });
    }
  }
  return {
    teamId: team.crewId,
    teamName: team.name,
    isDefault: team.isDefault === true,
    eligible: conflicts.length === 0,
    ...(reusable ? { reusableCoverageId: reusable.coverageId } : {}),
    capacity: capacity
      ? {
        date: capacity.date,
        availableMembers: capacity.availableMembers,
        plannedMinutes: capacity.plannedMinutes,
        theoreticalVisits: capacity.theoreticalVisits,
        executableVisits: capacity.executableVisits,
      }
      : null,
    committedVisitsPerDay: overlapping.reduce((sum, item) => sum + item.quantity, 0),
    committedMinutesPerDay: overlapping.reduce((sum, item) => {
      const workload = item.capacityTerms.workload;
      return sum + (workload ? item.quantity * workload.visitDurationMinutes * workload.requiredWorkers : 0);
    }, 0),
    conflicts,
  };
}

/** Active teams, best choice first; eligible teams precede the others. */
export function evaluateTeams(request: CoverageRequest, state: WorkforceState, today: string, teamId?: string): TeamEvaluation[] {
  return state.teams
    .filter((team) => team.status === 'ACTIVE' && (!teamId || team.crewId === teamId))
    .map((team) => evaluateTeam(team, request, state, today))
    .sort(comparePreference);
}

/**
 * Deterministic selection: eligible, default team, team that already covers the hours, most
 * free planned minutes, then id.
 */
function comparePreference(left: TeamEvaluation, right: TeamEvaluation): number {
  const free = (item: TeamEvaluation) => (item.capacity?.plannedMinutes ?? 0) - item.committedMinutesPerDay;
  return Number(right.eligible) - Number(left.eligible)
    || Number(right.isDefault) - Number(left.isDefault)
    || Number(Boolean(right.reusableCoverageId)) - Number(Boolean(left.reusableCoverageId))
    || free(right) - free(left)
    || (left.teamId < right.teamId ? -1 : 1);
}

export interface ReplanContext {
  actorId: string;
  at: string;
  correlationId: string;
  today: string;
}

/** Next supply version of a commitment, or null when `terms` publish the same supply. */
export function reviseCommitment(
  commitment: WorkforceCommitment,
  change: {
    terms?: CrewCapacityTerms;
    effectiveTo?: string;
    salesBlocked?: { salesBlocked: boolean; salesBlockedByCoverage: boolean };
    changeKind: CapacityChangeKind;
  },
  context: ReplanContext,
) {
  const range = { effectiveFrom: commitment.window.startDate, effectiveTo: change.effectiveTo ?? commitment.window.endDate };
  const terms = validateCrewCapacityTerms(change.terms ?? commitment.capacityTerms, range, { requireCrews: true }) as WorkforceCommitment['capacityTerms'];
  const [interval] = terms.workingIntervals;
  const next: WorkforceCommitment = {
    ...commitment,
    ...change.salesBlocked,
    commitmentVersion: commitment.commitmentVersion + 1,
    capacityTerms: terms,
    capacitySummary: calculateCommittedCapacity(terms, {
      effectiveFrom: range.effectiveFrom > context.today ? range.effectiveFrom : context.today,
      effectiveTo: range.effectiveTo,
    }),
    window: { ...commitment.window, endDate: range.effectiveTo, dailyWindow: { ...interval }, daysOfWeek: terms.workingDays },
    updatedAt: context.at,
  };
  if (
    JSON.stringify(terms) === JSON.stringify(commitment.capacityTerms)
    && next.salesBlocked === commitment.salesBlocked
    && next.window.endDate === commitment.window.endDate
  ) {
    return null;
  }
  return {
    next,
    expectedVersion: commitment.commitmentVersion,
    write: buildSupplyRecords({
      commitment: next,
      previousCommitmentVersion: commitment.commitmentVersion,
      changeKinds: [change.changeKind],
      actorId: context.actorId,
      at: context.at,
      correlationId: context.correlationId,
    }),
  };
}

/** Republish the members of every commitment of the changed teams. */
export function replanTeams(teamIds: readonly string[], state: WorkforceState, context: ReplanContext) {
  const teams = new Map(state.teams.map((team) => [team.crewId, team]));
  return holdingWorkforceCommitments(state.commitments, context.today)
    .filter((item) => teamIds.includes(item.capacityTerms.workforce.teamId))
    .flatMap((commitment) => {
      const { workforce } = commitment.capacityTerms;
      const team = teams.get(workforce.teamId);
      const revised = reviseCommitment(commitment, {
        terms: {
          ...commitment.capacityTerms,
          workforce: { ...workforce, members: team ? commitmentMembers(teamMembers(team), state.staff, context.today) : [] },
        },
        changeKind: CAPACITY_CHANGE_KIND.WORKFORCE_CHANGED,
      }, context);
      return revised ? [revised] : [];
    });
}

/** Commitments whose promised visits no longer fit after a change. Reported, never blocked. */
export function committedShortfalls(teamIds: readonly string[], state: WorkforceState, today: string): TeamConflict[] {
  const commitments = holdingWorkforceCommitments(state.commitments, today);
  return state.teams.filter((team) => teamIds.includes(team.crewId)).flatMap((team) => {
    const mine = commitments.filter((item) => item.capacityTerms.workforce.teamId === team.crewId);
    return [...new Set(mine.map((item) => item.communityId))].flatMap((communityId): TeamConflict[] => {
      const items = mine.filter((item) => item.communityId === communityId);
      const demands = items.map(demandOf).filter((demand): demand is NonNullable<typeof demand> => demand !== null);
      if (demands.length === 0) return [];
      const from = items.map((item) => item.window.startDate).sort()[0];
      const to = items.map((item) => item.window.endDate).sort().at(-1)!;
      const shortfall = findCommittedShortfall(demands, patternDates({ from, to, team, today }));
      return shortfall
        ? [{
          code: TEAM_CONFLICT.COMMITTED_CAPACITY_SHORTFALL,
          message: `On ${shortfall.date} ${shortfall.unplacedVisits} committed visits do not fit into the team's ${shortfall.availableMinutes} planned minutes`,
          teamId: team.crewId,
          communityId,
          date: shortfall.date,
          requiredMinutes: shortfall.requiredMinutes,
          availableMinutes: shortfall.availableMinutes,
          resources: [{ type: 'team', id: team.crewId }],
        }]
        : [];
    });
  });
}

export function teamChangeConflicts(teamIds: readonly string[], state: WorkforceState, today: string): TeamConflict[] {
  return findTeamChangeConflicts(teamIds, overlapState(state, today));
}

export function coverageCommitments(coverage: Pick<TeamCoverageDdbItem, 'coverageId'>, state: WorkforceState, today: string): WorkforceCommitment[] {
  return holdingWorkforceCommitments(state.commitments, today)
    .filter((item) => item.capacityTerms.workforce.coverageId === coverage.coverageId);
}

/** Reasons outside the commitment that stop new sales on it. Paid visits are never affected. */
function salesAreHalted(commitment: WorkforceCommitment, state: WorkforceState): boolean {
  const coverage = state.coverages.find((item) => item.coverageId === commitment.capacityTerms.workforce.coverageId);
  return state.vendorStatus !== 'ACTIVE'
    || !state.approvedCommunityIds.has(commitment.communityId)
    || coverage?.status === TEAM_COVERAGE_STATUS.SUSPENDED;
}

/**
 * Commitments whose new sales have to stop or can start again. Sales that were stopped for
 * another reason (a reduction below what is sold) stay stopped.
 */
export function salesStateRevisions(commitments: readonly WorkforceCommitment[], state: WorkforceState, context: ReplanContext) {
  return commitments.flatMap((commitment) => {
    const halted = salesAreHalted(commitment, state);
    if (halted ? commitment.salesBlocked === true : commitment.salesBlockedByCoverage !== true) return [];
    const revised = reviseCommitment(commitment, {
      salesBlocked: { salesBlocked: halted, salesBlockedByCoverage: halted },
      changeKind: CAPACITY_CHANGE_KIND.SALES_STATE_CHANGED,
    }, context);
    return revised ? [revised] : [];
  });
}

/** State with one row replaced, as it will be after the change commits. */
export function withTeam(state: WorkforceState, team: CrewDdbItem): WorkforceState {
  const others = state.teams.filter((item) => item.crewId !== team.crewId);
  return { ...state, teams: [...others, team] };
}

export function withStaff(state: WorkforceState, staff: StaffDdbItem): WorkforceState {
  return { ...state, staff: new Map(state.staff).set(staff.staffId, staff) };
}

export function withCoverage(state: WorkforceState, coverage: TeamCoverageDdbItem): WorkforceState {
  return { ...state, coverages: [...state.coverages.filter((item) => item.coverageId !== coverage.coverageId), coverage] };
}
