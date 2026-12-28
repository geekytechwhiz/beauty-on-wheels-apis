import { createHash } from 'crypto';

import {
  OPEN_ENDED_SUPPLY_DATE,
  WORKFORCE_BASED_CAPACITY,
  clockMinutes,
  isSupportedCommitmentTimezone,
  resolveCrewDaySchedules,
  resolveWorkforceLanes,
  type MinuteInterval,
} from '@api-hub/event-platform';
import { ValidationError } from '@api-hub/utils';

import type { DayOfWeek } from '../types/api-types';
import {
  TEAM_COVERAGE_ENTITY_TYPE,
  VendorKeyBuilder,
} from '../utils/constants/vendor-key-builder';
import { CAPACITY_HOLDING_STATUSES, type CapacityCommitmentDdbItem } from './capacity-commitment';
import { isCrewMinuteCommitment, isWorkforceCommitment, type WorkforceCommitment } from './commitment-supply';
import {
  CAPACITY_UNIT,
  WEEKDAY_ORDER,
  boundedRange,
  type CrewCapacityTerms,
  type TimeInterval,
} from './crew-capacity';
import {
  coverageIntervals,
  type OverlapTeam,
  type TeamOccupancy,
} from './team-overlap';
import {
  commitmentMembers,
  shiftDate,
  staffIdsOn,
  teamDayCapacity,
  teamMembers,
  type TeamDayCapacity,
  type VisitWorkload,
  type WorkforceSettings,
  type WorkforceTerms,
} from './workforce';
import type { CrewDdbItem, StaffDdbItem } from '../types/repository.types';

/**
 * RECURRING TEAM SERVICE COVERAGE
 * -------------------------------
 * Which team serves which community on which weekdays and hours. Commitments of several
 * packages can share one coverage; they then draw on the same members.
 *
 * SUSPENDED stops new sales on its commitments and keeps the team's time reserved, so paid
 * visits are still carried out. TERMINATED releases the time and needs all commitments ended.
 */

export const TEAM_COVERAGE_STATUS = {
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  TERMINATED: 'TERMINATED',
} as const;
export type TeamCoverageStatus = (typeof TEAM_COVERAGE_STATUS)[keyof typeof TEAM_COVERAGE_STATUS];

export interface TeamCoverageDdbItem {
  PK: string;
  SK: string;
  GSI3PK: string;
  GSI3SK: string;
  coverageId: string;
  vendorId: string;
  teamId: string;
  communityId: string;
  visitWindowId?: string;
  daysOfWeek: DayOfWeek[];
  startTime: string;
  endTime: string;
  timezone: string;
  effectiveFrom: string;
  /** Last day of service, null until it is ended. */
  effectiveTo: string | null;
  capacityMode: typeof WORKFORCE_BASED_CAPACITY;
  status: TeamCoverageStatus;
  statusReason?: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
  entityType: typeof TEAM_COVERAGE_ENTITY_TYPE;
}

export type TeamCoverageDto = Omit<TeamCoverageDdbItem, 'PK' | 'SK' | 'GSI3PK' | 'GSI3SK' | 'entityType'>;

export function toTeamCoverageDto(item: TeamCoverageDdbItem): TeamCoverageDto {
  const { PK: _pk, SK: _sk, GSI3PK: _gsiPk, GSI3SK: _gsiSk, entityType: _type, ...dto } = item;
  return dto;
}

/** Recurring hours of a team in a community, before or without a stored coverage. */
export type CoverageTerms = Pick<
  TeamCoverageDdbItem,
  'communityId' | 'daysOfWeek' | 'startTime' | 'endTime' | 'timezone' | 'effectiveFrom' | 'effectiveTo' | 'visitWindowId'
>;

export function coverageIdFor(vendorId: string, idempotencyKey: string): string {
  return `cov_${createHash('sha256').update(`teamCoverage|${vendorId}|${idempotencyKey}`).digest('hex').slice(0, 24)}`;
}

export function buildTeamCoverage(input: {
  coverageId: string;
  vendorId: string;
  teamId: string;
  terms: CoverageTerms;
  actorId: string;
  at: string;
}): TeamCoverageDdbItem {
  const { terms } = input;
  return {
    PK: VendorKeyBuilder.vendorPk(input.vendorId),
    SK: VendorKeyBuilder.teamCoverageSk(input.coverageId),
    GSI3PK: VendorKeyBuilder.capacityCommitmentGsi3Pk(terms.communityId),
    GSI3SK: VendorKeyBuilder.teamCoverageGsi3Sk(input.vendorId, input.coverageId),
    coverageId: input.coverageId,
    vendorId: input.vendorId,
    teamId: input.teamId,
    communityId: terms.communityId,
    ...(terms.visitWindowId ? { visitWindowId: terms.visitWindowId } : {}),
    daysOfWeek: WEEKDAY_ORDER.filter((day) => terms.daysOfWeek.includes(day)),
    startTime: terms.startTime,
    endTime: terms.endTime,
    timezone: terms.timezone,
    effectiveFrom: terms.effectiveFrom,
    effectiveTo: terms.effectiveTo,
    capacityMode: WORKFORCE_BASED_CAPACITY,
    status: TEAM_COVERAGE_STATUS.ACTIVE,
    version: 1,
    createdBy: input.actorId,
    createdAt: input.at,
    updatedBy: input.actorId,
    updatedAt: input.at,
    entityType: TEAM_COVERAGE_ENTITY_TYPE,
  };
}

function invalid(code: string, field: string, message: string): ValidationError {
  return new ValidationError(message, [{ code, field, message }]);
}

/**
 * Overnight coverages can be scheduled and are checked for overlaps. They cannot carry a
 * commitment yet: sellable inventory is kept per civil date.
 */
export function assertCoverageTerms(terms: CoverageTerms): void {
  if (!isSupportedCommitmentTimezone(terms.timezone)) {
    throw invalid('UNSUPPORTED_TIMEZONE', 'timezone', 'timezone must be a supported IANA zone such as Asia/Kolkata');
  }
  if (terms.startTime === terms.endTime) {
    throw invalid('EMPTY_INTERVAL', 'endTime', 'endTime must differ from startTime');
  }
  if (terms.effectiveTo !== null && terms.effectiveTo < terms.effectiveFrom) {
    throw invalid('INVALID_EFFECTIVE_RANGE', 'effectiveTo', 'effectiveTo must not be before effectiveFrom');
  }
}

export function isOccupying(coverage: Pick<TeamCoverageDdbItem, 'status'>): boolean {
  return coverage.status !== TEAM_COVERAGE_STATUS.TERMINATED;
}

export function coverageOccupancy(coverage: CoverageTerms & { coverageId: string; teamId: string }): TeamOccupancy {
  return {
    id: coverage.coverageId,
    teamId: coverage.teamId,
    communityId: coverage.communityId,
    timezone: coverage.timezone,
    effectiveFrom: coverage.effectiveFrom,
    effectiveTo: coverage.effectiveTo,
    intervalsOn: coverageIntervals(coverage),
  };
}

/** Time held by crew-unit commitments, one occupancy per assigned crew. */
export function crewUnitOccupancies(commitment: CapacityCommitmentDdbItem): TeamOccupancy[] {
  if (
    !isCrewMinuteCommitment(commitment)
    || isWorkforceCommitment(commitment)
    || !CAPACITY_HOLDING_STATUSES.includes(commitment.status)
  ) {
    return [];
  }
  const terms = commitment.capacityTerms;
  return terms.crewIds.map((crewId) => ({
    id: commitment.commitmentId,
    teamId: crewId,
    communityId: commitment.communityId,
    timezone: terms.timezone,
    effectiveFrom: commitment.window.startDate,
    effectiveTo: commitment.window.endDate,
    intervalsOn: (date) => resolveCrewDaySchedules(terms, [crewId], date)[0].working,
    crewUnit: true,
  }));
}

/** Everything the vendor's scheduling decisions depend on, read together. */
export interface WorkforceState {
  ledgerVersion: number;
  settings: WorkforceSettings;
  teams: CrewDdbItem[];
  staff: Map<string, StaffDdbItem>;
  coverages: TeamCoverageDdbItem[];
  commitments: CapacityCommitmentDdbItem[];
  /** Profile status of the vendor; null when there is no profile. */
  vendorStatus: string | null;
  approvedCommunityIds: ReadonlySet<string>;
}

export function occupanciesOf(state: Pick<WorkforceState, 'coverages' | 'commitments'>): TeamOccupancy[] {
  return [
    ...state.coverages.filter(isOccupying).map(coverageOccupancy),
    ...state.commitments.flatMap(crewUnitOccupancies),
  ];
}

export function overlapTeams(teams: readonly CrewDdbItem[]): Map<string, OverlapTeam> {
  return new Map(teams.map((team) => [team.crewId, {
    teamId: team.crewId,
    members: teamMembers(team),
    ...(team.equipmentIds ? { equipmentIds: team.equipmentIds } : {}),
  }]));
}

export function holdingWorkforceCommitments(commitments: readonly CapacityCommitmentDdbItem[], today: string): WorkforceCommitment[] {
  return commitments
    .filter((item): item is WorkforceCommitment => isWorkforceCommitment(item))
    .filter((item) => CAPACITY_HOLDING_STATUSES.includes(item.status) && item.window.endDate >= today);
}

/** Commitment terms for one team working the coverage hours. */
export function workforceTerms(input: {
  coverage: CoverageTerms & { coverageId: string };
  team: CrewDdbItem;
  staff: ReadonlyMap<string, StaffDdbItem>;
  offeringIds: string[];
  operationalBufferPercent: number;
  breakIntervals?: TimeInterval[];
  maxVisitsPerDay: number | null;
  workload?: VisitWorkload;
  today: string;
}): WorkforceTerms & CrewCapacityTerms & { crewIds: string[] } {
  const { coverage, team } = input;
  return {
    capacityUnit: CAPACITY_UNIT.CREW_MINUTES,
    capacityMode: WORKFORCE_BASED_CAPACITY,
    timezone: coverage.timezone,
    workingDays: coverage.daysOfWeek,
    workingIntervals: [{ startTime: coverage.startTime, endTime: coverage.endTime }],
    breakIntervals: input.breakIntervals ?? [],
    supportedOfferingIds: input.offeringIds,
    operationalBufferPercent: input.operationalBufferPercent,
    crewIds: [team.crewId],
    ...(coverage.visitWindowId ? { visitWindowId: coverage.visitWindowId } : {}),
    ...(input.workload ? { workload: input.workload } : {}),
    workforce: {
      capacityMode: WORKFORCE_BASED_CAPACITY,
      coverageId: coverage.coverageId,
      teamId: team.crewId,
      maxVisitsPerDay: input.maxVisitsPerDay,
      members: commitmentMembers(teamMembers(team), input.staff, input.today),
    },
  };
}

/** Commitment demand on one team: what must fit into the members' planned time. */
export interface CommittedDemand {
  commitmentId: string;
  terms: WorkforceTerms;
  effectiveFrom: string;
  effectiveTo: string;
  visitsPerDay: number;
  workload: VisitWorkload;
}

export function demandOf(commitment: WorkforceCommitment): CommittedDemand | null {
  const { workload } = commitment.capacityTerms;
  return workload
    ? {
      commitmentId: commitment.commitmentId,
      terms: commitment.capacityTerms as WorkforceTerms,
      effectiveFrom: commitment.window.startDate,
      effectiveTo: commitment.window.endDate,
      visitsPerDay: commitment.quantity,
      workload,
    }
    : null;
}

/**
 * Dates on which a team's weekly pattern can differ: the first week, and a week after every
 * membership change inside the validity.
 */
export function patternDates(input: { from: string; to: string; team: CrewDdbItem; today: string }): string[] {
  const from = input.from > input.today ? input.from : input.today;
  const range = boundedRange({ effectiveFrom: from, effectiveTo: input.to });
  const starts = [from, ...teamMembers(input.team).flatMap((member) => [
    member.effectiveFrom,
    ...(member.effectiveTo === null ? [] : [shiftDate(member.effectiveTo, 1)]),
  ])];
  const dates = new Set<string>();
  for (const start of starts) {
    if (start < from || start > range.effectiveTo) continue;
    for (let index = 0; index < 7; index += 1) {
      const date = shiftDate(start, index);
      if (date <= range.effectiveTo) dates.add(date);
    }
  }
  return [...dates].sort();
}

export interface CommittedShortfall {
  date: string;
  requiredMinutes: number;
  availableMinutes: number;
  unplacedVisits: number;
}

/**
 * First pattern date on which the committed visits of one team do not fit into the members'
 * planned minutes. Visits are placed on whole members (requiredWorkers at once), so minutes
 * that are left over in small pieces do not count. Demands with separate hours use separate
 * time; overlapping hours share it.
 */
export function findCommittedShortfall(demands: readonly CommittedDemand[], dates: readonly string[]): CommittedShortfall | null {
  for (const date of dates) {
    const active = demands.filter((demand) => date >= demand.effectiveFrom && date <= demand.effectiveTo);
    const lanesFor = new Map(active.map((demand) => [demand, laneBudgets(demand.terms, date)]));
    const groups = groupByOverlap(active);
    for (const group of groups) {
      const total = unionBudgets(group, date);
      const available = [...total.values()].reduce((sum, value) => sum + value, 0);
      let unplaced = 0;
      const ordered = [...group].sort((left, right) =>
        right.workload.requiredWorkers - left.workload.requiredWorkers
        || right.workload.visitDurationMinutes - left.workload.visitDurationMinutes);
      for (const demand of ordered) {
        const own = lanesFor.get(demand)!;
        if (own.size === 0) {
          if (isServed(demand, date)) unplaced += demand.visitsPerDay;
          continue;
        }
        const { requiredWorkers, visitDurationMinutes } = demand.workload;
        for (let visit = 0; visit < demand.visitsPerDay; visit += 1) {
          const free = [...own.keys()]
            .filter((memberId) => Math.min(own.get(memberId)!, total.get(memberId) ?? 0) >= visitDurationMinutes)
            .sort((left, right) => (total.get(right)! - total.get(left)!) || (left < right ? -1 : 1))
            .slice(0, requiredWorkers);
          if (free.length < requiredWorkers) {
            unplaced += demand.visitsPerDay - visit;
            break;
          }
          for (const memberId of free) {
            own.set(memberId, own.get(memberId)! - visitDurationMinutes);
            total.set(memberId, total.get(memberId)! - visitDurationMinutes);
          }
        }
      }
      if (unplaced > 0) {
        return {
          date,
          requiredMinutes: group.reduce((sum, demand) =>
            sum + demand.visitsPerDay * demand.workload.visitDurationMinutes * demand.workload.requiredWorkers, 0),
          availableMinutes: available,
          unplacedVisits: unplaced,
        };
      }
    }
  }
  return null;
}

function isServed(demand: CommittedDemand, date: string): boolean {
  return resolveCrewDaySchedules(demand.terms, [demand.terms.workforce.teamId], date)[0].working.length > 0;
}

function plannedMinutes(segments: readonly MinuteInterval[], bufferPercent: number): number {
  let covered = 0;
  let end = 0;
  for (const segment of [...segments].sort((left, right) => left.start - right.start)) {
    covered += Math.max(0, segment.end - Math.max(segment.start, end));
    end = Math.max(end, segment.end);
  }
  return Math.floor((covered * (100 - bufferPercent)) / 100);
}

function laneBudgets(terms: WorkforceTerms, date: string): Map<string, number> {
  return new Map(resolveWorkforceLanes(terms, date).map((lane) => [
    lane.memberId,
    plannedMinutes(lane.segments, terms.operationalBufferPercent),
  ]));
}

/** Planned minutes per member over the union of the group's hours. The largest buffer applies. */
function unionBudgets(group: readonly CommittedDemand[], date: string): Map<string, number> {
  const segments = new Map<string, MinuteInterval[]>();
  for (const demand of group) {
    for (const lane of resolveWorkforceLanes(demand.terms, date)) {
      segments.set(lane.memberId, [...(segments.get(lane.memberId) ?? []), ...lane.segments]);
    }
  }
  const buffer = Math.max(...group.map((demand) => demand.terms.operationalBufferPercent));
  return new Map([...segments].map(([memberId, items]) => [memberId, plannedMinutes(items, buffer)]));
}

function groupByOverlap(demands: readonly CommittedDemand[]): CommittedDemand[][] {
  const window = (demand: CommittedDemand) => ({
    start: clockMinutes(demand.terms.workingIntervals[0].startTime),
    end: clockMinutes(demand.terms.workingIntervals[0].endTime),
  });
  const groups: Array<{ end: number; items: CommittedDemand[] }> = [];
  for (const demand of [...demands].sort((left, right) => window(left).start - window(right).start)) {
    const last = groups[groups.length - 1];
    if (last && window(demand).start < last.end) {
      last.items.push(demand);
      last.end = Math.max(last.end, window(demand).end);
    } else {
      groups.push({ end: window(demand).end, items: [demand] });
    }
  }
  return groups.map((group) => group.items);
}

/** The weakest served day in the pattern: what the team can promise on every service day. */
export function guaranteedDayCapacity(
  terms: WorkforceTerms,
  dates: readonly string[],
  workload: VisitWorkload | undefined,
): TeamDayCapacity | null {
  let lowest: TeamDayCapacity | null = null;
  for (const date of dates) {
    if (resolveCrewDaySchedules(terms, [terms.workforce.teamId], date)[0].working.length === 0) continue;
    const day = teamDayCapacity(terms, date, workload);
    if (!lowest || compareCapacity(day, lowest) < 0) lowest = day;
  }
  return lowest;
}

function compareCapacity(left: TeamDayCapacity, right: TeamDayCapacity): number {
  return (left.executableVisits ?? 0) - (right.executableVisits ?? 0) || left.plannedMinutes - right.plannedMinutes;
}

/** An existing coverage that already gives the requested hours for the whole requested period. */
export function findReusableCoverage(
  coverages: readonly TeamCoverageDdbItem[],
  teamId: string,
  terms: CoverageTerms,
): TeamCoverageDdbItem | undefined {
  const days = [...terms.daysOfWeek].sort().join(',');
  return coverages.find((item) =>
    item.status === TEAM_COVERAGE_STATUS.ACTIVE
    && item.teamId === teamId
    && item.communityId === terms.communityId
    && item.timezone === terms.timezone
    && item.startTime === terms.startTime
    && item.endTime === terms.endTime
    && [...item.daysOfWeek].sort().join(',') === days
    && item.effectiveFrom <= terms.effectiveFrom
    && (item.effectiveTo === null || (terms.effectiveTo !== null && item.effectiveTo >= terms.effectiveTo)));
}

export function toOpenEnded(date: string): string | null {
  return date === OPEN_ENDED_SUPPLY_DATE ? null : date;
}

export function activeStaffCount(team: CrewDdbItem, staff: ReadonlyMap<string, StaffDdbItem>, date: string): number {
  return staffIdsOn(teamMembers(team), date).filter((staffId) => staff.get(staffId)?.status === 'ACTIVE').length;
}
