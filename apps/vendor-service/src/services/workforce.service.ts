import { randomUUID } from 'crypto';

import { civilDateInTimezone, clockMinutes } from '@api-hub/event-platform';
import { createChildLogger, createLogger } from '@api-hub/observability';
import {
  BaseError,
  ConditionalWriteConflictError,
  ConflictError,
  ForbiddenError,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';

import { CAPACITY_BUSINESS_TIMEZONE } from '../domain/capacity-commitment';
import { isCommunityId, isCoverageApproved } from '../domain/community';
import { CAPACITY_CHANGE_KIND, type TimeInterval } from '../domain/crew-capacity';
import {
  TEAM_COVERAGE_STATUS,
  activeStaffCount,
  assertCoverageTerms,
  buildTeamCoverage,
  coverageIdFor,
  holdingWorkforceCommitments,
  toTeamCoverageDto,
  type CoverageTerms,
  type TeamCoverageDdbItem,
  type TeamCoverageDto,
  type TeamCoverageStatus,
  type WorkforceState,
} from '../domain/team-coverage';
import { TEAM_CONFLICT, type TeamConflict } from '../domain/team-overlap';
import { VENDOR_CAPABILITY, type VendorCapability } from '../domain/vendor-self';
import {
  assertMembershipPeriods,
  isMemberOn,
  shiftDate,
  staffIdsOn,
  teamMembers,
  type StaffWorkSchedule,
  type TeamMember,
  type WorkforceSettings,
} from '../domain/workforce';
import {
  assertNoTeamConflicts,
  committedShortfalls,
  coverageCommitments,
  evaluateTeams,
  replanTeams,
  salesStateRevisions,
  reviseCommitment,
  teamChangeConflicts,
  withCoverage,
  withStaff,
  withTeam,
  type ReplanContext,
  type TeamEvaluation,
} from '../domain/workforce-planning';
import { getCatalogEntityLookup, type CatalogEntityLookup, type PackageWorkload } from '../integrations/catalog-entity-lookup';
import { CapabilitiesRepository, getCapabilitiesRepository } from '../repositories/capabilities.repository';
import { CommunitiesRepository, getCommunitiesRepository } from '../repositories/communities.repository';
import { StaffRepository, getStaffRepository } from '../repositories/staff.repository';
import { VendorsRepository, getVendorsRepository } from '../repositories/vendors.repository';
import {
  WORKFORCE_CHANGE_KIND,
  WorkforceRepository,
  getWorkforceRepository,
  type WorkforceChangeDdbItem,
  type WorkforceChangeKind,
  type WorkforceWrite,
} from '../repositories/workforce.repository';
import {
  AddTeamMemberSchema,
  CreateTeamCoverageSchema,
  TeamCoverageActionSchema,
  UpdateStaffWorkScheduleSchema,
  UpdateTeamCoverageSchema,
  UpdateTeamMemberSchema,
  UpdateWorkforceSettingsSchema,
  ValidateTeamCoverageSchema,
  parseWorkforceBody,
} from '../schemas/workforce.schema';
import type { CrewDdbItem, StaffDdbItem, VendorDdbItem } from '../types/repository.types';
import { WORKFORCE_CHANGE_ENTITY_TYPE, VendorKeyBuilder } from '../utils/constants/vendor-key-builder';
import {
  assertActiveVendorRoute,
  assertAdminAccess,
  assertVendorAction,
  decodeCursor,
  encodeCursor,
  getAuthenticatedUserId,
  getIdempotencyKey,
  getPathParam,
  getVendorId,
  isAdminCaller,
  isVendorOwner,
  parseLimit,
} from '../utils/helpers';

const baseLogger = createLogger({ service: 'workforce-service', redactPII: true });

/** Decisions are recomputed from fresh state when another write to the same vendor wins. */
const MAX_ATTEMPTS = 4;

/** Three writes per commitment, so a batch stays well inside one transaction. */
const SALES_STATE_BATCH = 25;

export const COVERAGE_ACTION = { SUSPEND: 'suspend', RESUME: 'resume', TERMINATE: 'terminate' } as const;
type CoverageAction = (typeof COVERAGE_ACTION)[keyof typeof COVERAGE_ACTION];

interface Actor {
  userId: string;
  isAdmin: boolean;
}

export interface TeamMemberDto extends TeamMember {
  name?: string;
  status: string;
  /** On the team today. False for past and planned periods. */
  current: boolean;
}

export interface TeamWorkforceDto {
  teamId: string;
  name: string;
  status: string;
  isDefault: boolean;
  revision: number;
  equipmentIds: string[];
  activeStaffCount: number;
  members: TeamMemberDto[];
  communityIds: string[];
}

export interface FeasibilityDto {
  feasible: boolean;
  /** Always true: acceptance repeats every check against the state at that moment. */
  revalidatedOnAcceptance: true;
  selectedTeamId: string | null;
  workload: PackageWorkload | null;
  /** Problems no choice of team can solve. */
  blockers: TeamConflict[];
  teams: TeamEvaluation[];
  /** Dated leave is applied by Availability to the published inventory, not here. */
  excludes: ['staffLeave'];
}

export interface WorkforceChangeResult {
  conflicts: TeamConflict[];
  republishedCommitmentIds: string[];
}

export type Decision = Omit<WorkforceWrite, 'vendorId' | 'at' | 'expectedLedgerVersion' | 'change'> & {
  kind: WorkforceChangeKind;
  subject: Pick<WorkforceChangeDdbItem, 'teamId' | 'staffId' | 'coverageId' | 'before' | 'after' | 'reason'>;
};

export class WorkforceService {
  private readonly logger = createChildLogger(baseLogger, { service: 'WorkforceService' });

  constructor(
    private readonly repository: WorkforceRepository = getWorkforceRepository(),
    private readonly vendors: Pick<VendorsRepository, 'getVendorById'> = getVendorsRepository(),
    private readonly staff: Pick<StaffRepository, 'listMembershipsByUserId'> = getStaffRepository(),
    private readonly communities: Pick<CommunitiesRepository, 'getCoverage' | 'listByVendor'> = getCommunitiesRepository(),
    private readonly capabilities: Pick<CapabilitiesRepository, 'getCapabilities'> = getCapabilitiesRepository(),
    private readonly catalog: Pick<CatalogEntityLookup, 'packageWorkload'> = getCatalogEntityLookup(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  today(): string {
    return civilDateInTimezone(this.now(), CAPACITY_BUSINESS_TIMEZONE);
  }

  // ---- settings and summary ------------------------------------------------

  async getSettings(request: LambdaRequest): Promise<{ data: WorkforceSettings }> {
    const { vendorId } = await this.authorize(request, VENDOR_CAPABILITY.CREW_VIEW);
    return { data: await this.repository.getSettings(vendorId) };
  }

  /** New limits apply to every later decision. Existing coverage that now breaks a limit is reported. */
  async updateSettings(request: LambdaRequest): Promise<{ data: WorkforceSettings; meta: WorkforceChangeResult }> {
    const { vendorId, actor } = await this.authorize(request, VENDOR_CAPABILITY.CREW_MANAGE);
    const body = parseWorkforceBody(UpdateWorkforceSettingsSchema, request);
    const { state, write } = await this.decide(vendorId, actor, request, (current) => {
      const settings = { ...current.settings, ...body };
      return {
        kind: WORKFORCE_CHANGE_KIND.SETTINGS,
        subject: { before: { ...current.settings }, after: settings },
        settings,
        commitments: [],
      };
    });
    const next = { ...state, settings: write.settings! };
    return {
      data: next.settings,
      meta: { conflicts: teamChangeConflicts(next.teams.map((team) => team.crewId), next, this.today()), republishedCommitmentIds: [] },
    };
  }

  /** Workforce figures of one vendor. Sold and free minutes come from Availability. */
  async getSummary(request: LambdaRequest) {
    const { vendorId } = await this.authorize(request, VENDOR_CAPABILITY.CREW_VIEW);
    const today = this.today();
    const [state, communities] = await Promise.all([
      this.repository.loadState(vendorId),
      this.communities.listByVendor(vendorId),
    ]);
    const teams = state.teams.map((team) => this.toTeamDto(team, state, today));
    const activeTeamIds = state.teams.filter((team) => team.status === 'ACTIVE').map((team) => team.crewId);
    const assigned = new Set(state.teams.filter((team) => team.status === 'ACTIVE').flatMap((team) => staffIdsOn(teamMembers(team), today)));
    const activeStaff = [...state.staff.values()].filter((item) => item.status === 'ACTIVE');
    return {
      data: {
        vendorId,
        asOfDate: today,
        activeStaffCount: activeStaff.length,
        unassignedStaffCount: activeStaff.filter((item) => !assigned.has(item.staffId)).length,
        activeTeamCount: activeTeamIds.length,
        approvedCommunityIds: communities.filter((item) => isCoverageApproved(item)).map((item) => item.communityId),
        activeCommitmentCount: state.commitments.filter((item) => item.status !== 'CANCELLED' && item.window.endDate >= today).length,
        workforceCommitmentCount: holdingWorkforceCommitments(state.commitments, today).length,
        settings: state.settings,
        staff: [...state.staff.values()].map((person) => ({
          staffId: person.staffId,
          name: person.name,
          status: person.status,
          workSchedule: person.workSchedule ?? null,
          offeringIds: person.offeringIds ?? null,
          teamIds: state.teams.filter((team) => staffIdsOn(teamMembers(team), today).includes(person.staffId)).map((team) => team.crewId),
        })),
        teams,
        coverages: state.coverages.map(toTeamCoverageDto),
        conflicts: teamChangeConflicts(activeTeamIds, state, today),
        shortfalls: committedShortfalls(activeTeamIds, state, today),
      },
    };
  }

  async listChanges(request: LambdaRequest) {
    const { vendorId } = await this.authorize(request, VENDOR_CAPABILITY.CREW_VIEW);
    const page = await this.repository.listChanges({
      vendorId,
      limit: parseLimit(request.params?.limit) ?? 25,
      lastEvaluatedKey: decodeCursor(request.params?.cursor),
    });
    return {
      data: {
        items: page.items.map(({ PK: _pk, SK: _sk, entityType: _type, ...item }) => item),
        pagination: { nextCursor: encodeCursor(page.lastEvaluatedKey), hasMore: Boolean(page.lastEvaluatedKey) },
      },
    };
  }

  // ---- teams and members ---------------------------------------------------

  async addMember(request: LambdaRequest): Promise<{ data: TeamWorkforceDto; meta: WorkforceChangeResult }> {
    const { vendorId, actor } = await this.authorize(request, VENDOR_CAPABILITY.CREW_MANAGE);
    const teamId = getPathParam(request, 'crewId');
    const body = parseWorkforceBody(AddTeamMemberSchema, request);
    const today = this.today();
    const effectiveFrom = body.effectiveFrom ?? today;
    if (effectiveFrom < today) {
      throw new ValidationError('Membership cannot start in the past', [
        { code: 'MEMBERSHIP_START_IN_PAST', field: 'effectiveFrom', message: 'Past membership is history and cannot be changed' },
      ]);
    }
    const member: TeamMember = { staffId: body.staffId, effectiveFrom, effectiveTo: body.effectiveTo ?? null };
    return this.changeTeam({ vendorId, teamId, actor, request, joiningStaffIds: [body.staffId] }, (team) => {
      const members = teamMembers(team);
      // Repeating the same request changes nothing.
      if (members.some((item) => item.staffId === member.staffId && item.effectiveFrom === member.effectiveFrom && item.effectiveTo === member.effectiveTo)) {
        return null;
      }
      return { ...team, members: [...members, member] };
    });
  }

  /** Ends a membership (effectiveTo) or moves its start. History before today stays as it was. */
  async updateMember(request: LambdaRequest): Promise<{ data: TeamWorkforceDto; meta: WorkforceChangeResult }> {
    const { vendorId, actor } = await this.authorize(request, VENDOR_CAPABILITY.CREW_MANAGE);
    const teamId = getPathParam(request, 'crewId');
    const staffId = getPathParam(request, 'staffId');
    const body = parseWorkforceBody(UpdateTeamMemberSchema, request);
    const today = this.today();
    return this.changeTeam({ vendorId, teamId, actor, request, joiningStaffIds: [] }, (team) => {
      const members = teamMembers(team);
      const index = members.findIndex((item) => item.staffId === staffId && (item.effectiveTo === null || item.effectiveTo >= today));
      if (index < 0) throw new NotFoundError('This person has no current or planned membership of the team');
      const current = members[index];
      if (body.effectiveFrom !== undefined && (current.effectiveFrom < today || body.effectiveFrom < today)) {
        throw new ConflictError('A membership that has started keeps its start date', [
          { code: 'MEMBERSHIP_ALREADY_STARTED', field: 'effectiveFrom', message: `Member since ${current.effectiveFrom}` },
        ]);
      }
      if (body.effectiveTo && body.effectiveTo < shiftDate(today, -1)) {
        throw new ValidationError('Membership cannot end in the past', [
          { code: 'MEMBERSHIP_END_IN_PAST', field: 'effectiveTo', message: `The earliest end date is ${shiftDate(today, -1)}` },
        ]);
      }
      const next: TeamMember = {
        ...current,
        ...(body.effectiveFrom !== undefined ? { effectiveFrom: body.effectiveFrom } : {}),
        ...(body.effectiveTo !== undefined ? { effectiveTo: body.effectiveTo } : {}),
      };
      // A period that would end before it starts never happened.
      const kept = next.effectiveTo !== null && next.effectiveTo < next.effectiveFrom ? [] : [next];
      return { ...team, members: [...members.slice(0, index), ...kept, ...members.slice(index + 1)] };
    });
  }

  /**
   * Saves a team built by the crew API (create, roster replacement, status). Shares the
   * overlap checks and the republishing of supply with the membership routes.
   */
  async saveTeam(input: {
    vendorId: string;
    actorId: string;
    correlationId?: string;
    teamId: string;
    joiningStaffIds: (current: CrewDdbItem | null) => string[];
    build: (current: CrewDdbItem | null) => CrewDdbItem;
  }): Promise<CrewDdbItem> {
    const context = { userId: input.actorId, isAdmin: false };
    const { write } = await this.decide(input.vendorId, context, input.correlationId, (state) => {
      const current = state.teams.find((team) => team.crewId === input.teamId) ?? null;
      return this.teamDecision(state, current, input.build(current), input.joiningStaffIds(current), context, input.correlationId);
    });
    return write.team!.item;
  }

  private async changeTeam(
    input: { vendorId: string; teamId: string; actor: Actor; request: LambdaRequest; joiningStaffIds: string[] },
    change: (team: CrewDdbItem) => CrewDdbItem | null,
  ): Promise<{ data: TeamWorkforceDto; meta: WorkforceChangeResult }> {
    const today = this.today();
    const result = await this.decide(input.vendorId, input.actor, input.request, (state) => {
      const current = state.teams.find((team) => team.crewId === input.teamId);
      if (!current) throw new NotFoundError('Team not found');
      const next = change(current);
      if (!next) return null;
      return this.teamDecision(state, current, next, input.joiningStaffIds, input.actor, correlationIdOf(input.request));
    });
    const team = result.write?.team?.item ?? result.state.teams.find((item) => item.crewId === input.teamId)!;
    const next = withRevised(withTeam(result.state, team), result.write);
    return {
      data: this.toTeamDto(team, next, today),
      meta: {
        conflicts: committedShortfalls([team.crewId], next, today),
        republishedCommitmentIds: result.write?.commitments.map((item) => item.next.commitmentId) ?? [],
      },
    };
  }

  private teamDecision(
    state: WorkforceState,
    current: CrewDdbItem | null,
    draft: CrewDdbItem,
    joiningStaffIds: string[],
    actor: Actor,
    correlationId: string | undefined,
  ): Decision {
    const context = this.context(actor, correlationId);
    const members = teamMembers(draft);
    assertMembershipPeriods(members);
    for (const staffId of joiningStaffIds) {
      const person = state.staff.get(staffId);
      if (!person) throw new ValidationError('Every crew member must belong to this vendor');
      if (person.status !== 'ACTIVE') throw new ValidationError('Inactive staff cannot be added to a crew');
    }
    const occupied = state.coverages.some((item) => item.teamId === draft.crewId && item.status !== TEAM_COVERAGE_STATUS.TERMINATED);
    if (draft.status !== 'ACTIVE' && occupied) {
      throw new ConflictError('Terminate the coverage of this team before deactivating it', [
        { code: 'TEAM_HAS_COVERAGE', field: 'status', message: 'The team still serves communities' },
      ]);
    }
    const team: CrewDdbItem = {
      ...draft,
      members,
      staffIds: staffIdsOn(members, context.today),
      revision: (current?.revision ?? 0) + 1,
      updatedAt: context.at,
    };
    const next = withTeam(state, team);
    assertNoTeamConflicts(newConflicts(teamChangeConflicts([team.crewId], state, context.today), teamChangeConflicts([team.crewId], next, context.today)));
    return {
      kind: WORKFORCE_CHANGE_KIND.TEAM,
      subject: { teamId: team.crewId, ...changedFields(current, team, ['name', 'vanLabel', 'status', 'members', 'equipmentIds', 'planningVisitLimit']) },
      team: { item: team, expectedRevision: current?.revision ?? null, joiningStaffIds },
      commitments: replanTeams([team.crewId], next, context),
    };
  }

  // ---- staff schedules -----------------------------------------------------

  async updateStaffSchedule(request: LambdaRequest) {
    const { vendorId, actor } = await this.authorize(request, VENDOR_CAPABILITY.STAFF_MANAGE);
    const staffId = getPathParam(request, 'staffId');
    const body = parseWorkforceBody(UpdateStaffWorkScheduleSchema, request);
    const schedule = body.workSchedule ? normalizeSchedule(body.workSchedule) : body.workSchedule;
    const context = this.context(actor, correlationIdOf(request));
    const { state, write } = await this.decide(vendorId, actor, request, (current) => {
      const person = current.staff.get(staffId);
      if (!person) throw new NotFoundError('Staff member not found');
      if (person.status !== 'ACTIVE') throw new ConflictError('Only active staff have a work schedule');
      const next: StaffDdbItem = { ...person };
      if (schedule !== undefined) setOrDelete(next, 'workSchedule', schedule);
      if (body.offeringIds !== undefined) setOrDelete(next, 'offeringIds', body.offeringIds && [...new Set(body.offeringIds)]);
      const after = withStaff(current, next);
      const teamIds = after.teams.filter((team) => teamMembers(team).some((member) => member.staffId === staffId)).map((team) => team.crewId);
      assertNoTeamConflicts(newConflicts(teamChangeConflicts(teamIds, current, context.today), teamChangeConflicts(teamIds, after, context.today)));
      return {
        kind: WORKFORCE_CHANGE_KIND.STAFF_SCHEDULE,
        subject: { staffId, ...changedFields(person, next, ['workSchedule', 'offeringIds']) },
        staff: { staffId, workSchedule: next.workSchedule ?? null, offeringIds: next.offeringIds ?? null },
        commitments: replanTeams(teamIds, after, context),
      };
    });
    const person = { ...state.staff.get(staffId)! };
    setOrDelete(person, 'workSchedule', write.staff!.workSchedule);
    setOrDelete(person, 'offeringIds', write.staff!.offeringIds);
    const next = withRevised(withStaff(state, person), write);
    const teamIds = next.teams.filter((team) => teamMembers(team).some((member) => member.staffId === staffId)).map((team) => team.crewId);
    return {
      data: { staffId, workSchedule: person.workSchedule ?? null, offeringIds: person.offeringIds ?? null, teamIds },
      meta: {
        conflicts: committedShortfalls(teamIds, next, context.today),
        republishedCommitmentIds: write.commitments.map((item) => item.next.commitmentId),
      },
    };
  }

  // ---- coverage ------------------------------------------------------------

  async listCoverages(request: LambdaRequest) {
    const { vendorId } = await this.authorize(request, VENDOR_CAPABILITY.COMMUNITY_VIEW);
    const { communityId, teamId, date } = request.params ?? {};
    const status = coverageStatusParam(request.params?.status);
    const items = (await this.repository.listCoverages(vendorId)).filter((item) =>
      (!communityId || item.communityId === communityId)
      && (!teamId || item.teamId === teamId)
      && (!status || item.status === status)
      && (!date || (item.effectiveFrom <= date && (item.effectiveTo === null || item.effectiveTo >= date))));
    return { data: { items: items.map(toTeamCoverageDto), pagination: { nextCursor: null, hasMore: false } } };
  }

  /** Coverage of every vendor in one community. Platform administrators only. */
  async listCommunityCoverages(request: LambdaRequest) {
    assertAdminAccess(request);
    const communityId = getPathParam(request, 'communityId');
    if (!isCommunityId(communityId)) throw new ValidationError('Invalid communityId');
    const status = coverageStatusParam(request.params?.status);
    const page = await this.repository.listCoveragesByCommunity({
      communityId,
      limit: parseLimit(request.params?.limit) ?? 50,
      lastEvaluatedKey: decodeCursor(request.params?.cursor),
    });
    return {
      data: {
        items: page.items.filter((item) => !status || item.status === status).map(toTeamCoverageDto),
        pagination: { nextCursor: encodeCursor(page.lastEvaluatedKey), hasMore: Boolean(page.lastEvaluatedKey) },
      },
    };
  }

  async getCoverage(request: LambdaRequest) {
    const { vendorId } = await this.authorize(request, VENDOR_CAPABILITY.COMMUNITY_VIEW);
    const today = this.today();
    const state = await this.repository.loadState(vendorId);
    const coverage = requireCoverage(state, getPathParam(request, 'coverageId'));
    return {
      data: {
        ...toTeamCoverageDto(coverage),
        commitments: coverageCommitments(coverage, state, today).map((item) => ({
          commitmentId: item.commitmentId,
          offeringIds: item.capacityTerms.supportedOfferingIds,
          visitsPerDay: item.quantity,
          status: item.status,
          salesBlocked: item.salesBlocked === true,
        })),
        conflicts: teamChangeConflicts([coverage.teamId], state, today)
          .filter((item) => item.coverageId === coverage.coverageId || item.communityId === coverage.communityId),
      },
    };
  }

  /** Dry run: which teams can take these hours, and why the others cannot. Writes nothing. */
  async validateCoverage(request: LambdaRequest): Promise<{ data: FeasibilityDto }> {
    const { vendorId } = await this.authorize(request, VENDOR_CAPABILITY.COMMUNITY_VIEW);
    const body = parseWorkforceBody(ValidateTeamCoverageSchema, request);
    const { offeringIds, visitsPerDay, teamId, ...terms } = body;
    return { data: await this.feasibility({ vendorId, terms, offeringIds, visitsPerDay, teamId }) };
  }

  async feasibility(input: {
    vendorId: string;
    terms: CoverageTerms;
    offeringIds?: string[];
    visitsPerDay?: number;
    workload?: PackageWorkload;
    operationalBufferPercent?: number;
    breakIntervals?: TimeInterval[];
    teamId?: string;
  }): Promise<FeasibilityDto> {
    assertCoverageTerms(input.terms);
    const [state, community, unsupported, workload] = await Promise.all([
      this.repository.loadState(input.vendorId),
      this.communities.getCoverage(input.vendorId, input.terms.communityId),
      this.unsupportedOfferings(input.vendorId, input.offeringIds ?? []),
      input.workload ?? (input.offeringIds ? this.catalog.packageWorkload(input.offeringIds) : undefined),
    ]);
    const blockers: TeamConflict[] = [];
    if (!isCoverageApproved(community)) blockers.push(communityNotApproved(input.terms.communityId, input.teamId));
    const teams = evaluateTeams({
      terms: input.terms,
      offeringIds: input.offeringIds ?? [],
      visitsPerDay: input.visitsPerDay,
      workload,
      operationalBufferPercent: input.operationalBufferPercent,
      breakIntervals: input.breakIntervals,
    }, state, this.today(), input.teamId);
    if (input.teamId && teams.length === 0) throw new NotFoundError('Team not found or not active');
    if (unsupported.length > 0) {
      blockers.push({
        code: TEAM_CONFLICT.OFFERING_NOT_SUPPORTED,
        message: `Vendor has not enabled offering(s): ${unsupported.join(', ')}`,
        teamId: input.teamId ?? '',
        resources: [],
      });
    }
    if (teams.length === 0) {
      blockers.push({
        code: TEAM_CONFLICT.INSUFFICIENT_WORKFORCE,
        message: 'The vendor has no active team',
        teamId: '',
        communityId: input.terms.communityId,
        resources: [],
      });
    }
    const selected = blockers.length === 0 ? teams.find((team) => team.eligible) : undefined;
    return {
      feasible: Boolean(selected),
      revalidatedOnAcceptance: true,
      selectedTeamId: selected?.teamId ?? null,
      workload: workload ?? null,
      blockers,
      teams,
      excludes: ['staffLeave'],
    };
  }

  async createCoverage(request: LambdaRequest): Promise<{ data: TeamCoverageDto; meta: WorkforceChangeResult }> {
    const { vendorId, actor } = await this.authorize(request, VENDOR_CAPABILITY.COMMUNITY_MANAGE);
    const coverageId = coverageIdFor(vendorId, getIdempotencyKey(request));
    const { teamId, ...terms } = parseWorkforceBody(CreateTeamCoverageSchema, request);
    assertCoverageTerms(terms);
    const context = this.context(actor, correlationIdOf(request));
    if (terms.effectiveFrom < context.today) {
      throw new ValidationError('Coverage cannot start in the past', [
        { code: 'COVERAGE_START_IN_PAST', field: 'effectiveFrom', message: `The earliest start date is ${context.today}` },
      ]);
    }
    await this.assertCommunityApproved(vendorId, terms.communityId, teamId);
    const { state, write } = await this.decide(vendorId, actor, request, (current) => {
      const existing = current.coverages.find((item) => item.coverageId === coverageId);
      if (existing) {
        const same = existing.teamId === teamId && existing.communityId === terms.communityId && existing.effectiveFrom === terms.effectiveFrom;
        if (!same) throw new ConflictError('Idempotency-Key was already used with a different request');
        return null;
      }
      const team = current.teams.find((item) => item.crewId === teamId);
      if (!team) throw new NotFoundError('Team not found');
      if (team.status !== 'ACTIVE') throw new ConflictError('The team is not active', [{ code: 'CREW_NOT_ACTIVE', field: 'teamId', message: 'Activate the team first' }]);
      const [evaluation] = evaluateTeams({ terms, offeringIds: [] }, current, context.today, teamId);
      // Hours can be agreed before the people are hired; only clashes with other work are refused.
      assertNoTeamConflicts(evaluation.conflicts.filter((item) => item.code !== TEAM_CONFLICT.INSUFFICIENT_WORKFORCE));
      const item = buildTeamCoverage({ coverageId, vendorId, teamId, terms, actorId: actor.userId, at: context.at });
      return {
        kind: WORKFORCE_CHANGE_KIND.COVERAGE_CREATED,
        subject: { coverageId, teamId, after: { ...terms } },
        coverage: { item, expectedVersion: null },
        requireApprovedCommunityId: terms.communityId,
        commitments: [],
      };
    });
    const item = write?.coverage?.item ?? state.coverages.find((entry) => entry.coverageId === coverageId)!;
    return { data: toTeamCoverageDto(item), meta: { conflicts: [], republishedCommitmentIds: [] } };
  }

  /**
   * Changes hours, days or validity. The commitments on the coverage follow the new hours in
   * the same write. Taking time away from them is an administrator decision; paid visits are
   * never cancelled, Availability reports those that no longer fit.
   */
  async updateCoverage(request: LambdaRequest): Promise<{ data: TeamCoverageDto; meta: WorkforceChangeResult }> {
    const { vendorId, actor } = await this.authorize(request, VENDOR_CAPABILITY.COMMUNITY_MANAGE);
    const coverageId = getPathParam(request, 'coverageId');
    const { version, confirmImpact, reason, visitWindowId, ...patch } = parseWorkforceBody(UpdateTeamCoverageSchema, request);
    const context = this.context(actor, correlationIdOf(request));
    const { state, write } = await this.decide(vendorId, actor, request, (current) => {
      const before = requireCoverage(current, coverageId);
      assertVersion(before, version);
      if (before.status === TEAM_COVERAGE_STATUS.TERMINATED) throw terminated();
      if (patch.effectiveFrom !== undefined && patch.effectiveFrom !== before.effectiveFrom
        && (before.effectiveFrom <= context.today || patch.effectiveFrom < context.today)) {
        throw new ConflictError('Coverage that has started keeps its start date', [
          { code: 'COVERAGE_ALREADY_STARTED', field: 'effectiveFrom', message: `Started on ${before.effectiveFrom}` },
        ]);
      }
      const next: TeamCoverageDdbItem = {
        ...before,
        ...withoutUndefined(patch),
        version: before.version + 1,
        updatedBy: actor.userId,
        updatedAt: context.at,
      };
      if (visitWindowId !== undefined) setOrDelete(next, 'visitWindowId', visitWindowId);
      assertCoverageTerms(next);
      const after = withCoverage(current, next);
      const commitments = coverageCommitments(before, current, context.today);
      if (commitments.length > 0) assertCommitmentsAllow({ before, next, commitments, actor, confirmImpact });
      assertNoTeamConflicts(newConflicts(
        teamChangeConflicts([before.teamId], current, context.today),
        teamChangeConflicts([before.teamId], after, context.today),
      ));
      return {
        kind: WORKFORCE_CHANGE_KIND.COVERAGE_CHANGED,
        subject: {
          coverageId,
          teamId: before.teamId,
          ...changedFields(before, next, ['daysOfWeek', 'startTime', 'endTime', 'effectiveFrom', 'effectiveTo', 'visitWindowId']),
          ...(reason ? { reason } : {}),
        },
        coverage: { item: next, expectedVersion: before.version },
        commitments: commitments.flatMap((commitment) => {
          const revised = reviseCommitment(commitment, {
            terms: {
              ...commitment.capacityTerms,
              workingDays: next.daysOfWeek,
              workingIntervals: [{ startTime: next.startTime, endTime: next.endTime }],
              ...(next.visitWindowId ? { visitWindowId: next.visitWindowId } : {}),
            },
            changeKind: reducesHours(before, next) ? CAPACITY_CHANGE_KIND.HOURS_REDUCED : CAPACITY_CHANGE_KIND.HOURS_INCREASED,
          }, context);
          return revised ? [revised] : [];
        }),
      };
    });
    return this.coverageResult(state, write);
  }

  async coverageAction(request: LambdaRequest): Promise<{ data: TeamCoverageDto; meta: WorkforceChangeResult }> {
    const { vendorId, actor } = await this.authorize(request, VENDOR_CAPABILITY.COMMUNITY_MANAGE);
    const coverageId = getPathParam(request, 'coverageId');
    const action = getPathParam(request, 'action') as CoverageAction;
    if (!Object.values(COVERAGE_ACTION).includes(action)) {
      throw new ValidationError(`Unknown action. Supported: ${Object.values(COVERAGE_ACTION).join(', ')}`);
    }
    const { version, reason } = parseWorkforceBody(TeamCoverageActionSchema, request);
    const context = this.context(actor, correlationIdOf(request));
    const target = {
      [COVERAGE_ACTION.SUSPEND]: { status: TEAM_COVERAGE_STATUS.SUSPENDED, kind: WORKFORCE_CHANGE_KIND.COVERAGE_SUSPENDED },
      [COVERAGE_ACTION.RESUME]: { status: TEAM_COVERAGE_STATUS.ACTIVE, kind: WORKFORCE_CHANGE_KIND.COVERAGE_RESUMED },
      [COVERAGE_ACTION.TERMINATE]: { status: TEAM_COVERAGE_STATUS.TERMINATED, kind: WORKFORCE_CHANGE_KIND.COVERAGE_TERMINATED },
    }[action];
    const { state, write } = await this.decide(vendorId, actor, request, (current) => {
      const before = requireCoverage(current, coverageId);
      if (before.status === target.status) return null;
      assertVersion(before, version);
      if (before.status === TEAM_COVERAGE_STATUS.TERMINATED) throw terminated();
      const commitments = coverageCommitments(before, current, context.today);
      if (action === COVERAGE_ACTION.TERMINATE && commitments.length > 0) {
        throw new ConflictError('End the commitments on this coverage before terminating it', commitments.map((item) => ({
          code: 'COVERAGE_HAS_COMMITMENTS',
          field: 'coverageId',
          message: `Commitment ${item.commitmentId} is ${item.status}`,
          commitmentId: item.commitmentId,
        })));
      }
      const next: TeamCoverageDdbItem = {
        ...before,
        status: target.status,
        statusReason: reason,
        ...(action === COVERAGE_ACTION.TERMINATE && (before.effectiveTo === null || before.effectiveTo > context.today)
          ? { effectiveTo: before.effectiveFrom > context.today ? before.effectiveFrom : context.today }
          : {}),
        version: before.version + 1,
        updatedBy: actor.userId,
        updatedAt: context.at,
      };
      return {
        kind: target.kind,
        subject: { coverageId, teamId: before.teamId, before: { status: before.status }, after: { status: next.status }, reason },
        coverage: { item: next, expectedVersion: before.version },
        commitments: salesStateRevisions(commitments, withCoverage(current, next), context),
      };
    });
    if (!write) return { data: toTeamCoverageDto(requireCoverage(state, coverageId)), meta: { conflicts: [], republishedCommitmentIds: [] } };
    return this.coverageResult(state, write);
  }

  /**
   * Stops or restores new sales on the vendor's team commitments after its status or a community
   * approval changed. Reads the current state itself, so it is safe to repeat and to run late.
   */
  async syncSalesState(input: { vendorId: string; actorId: string; reason?: string; correlationId?: string }): Promise<string[]> {
    const actor: Actor = { userId: input.actorId, isAdmin: true };
    const context = this.context(actor, input.correlationId);
    const changed: string[] = [];
    for (;;) {
      const { write } = await this.decide(input.vendorId, actor, context.correlationId, (state) => {
        const commitments = salesStateRevisions(holdingWorkforceCommitments(state.commitments, context.today), state, context)
          .slice(0, SALES_STATE_BATCH);
        if (commitments.length === 0) return null;
        return {
          kind: WORKFORCE_CHANGE_KIND.SALES_STATE_CHANGED,
          subject: { after: { vendorStatus: state.vendorStatus }, ...(input.reason ? { reason: input.reason } : {}) },
          commitments,
        };
      });
      if (!write) return changed;
      changed.push(...write.change.commitmentIds);
    }
  }

  private coverageResult(state: WorkforceState, write: WorkforceWrite) {
    const item = write.coverage!.item;
    const next = withRevised(withCoverage(state, item), write);
    return {
      data: toTeamCoverageDto(item),
      meta: { conflicts: committedShortfalls([item.teamId], next, this.today()), republishedCommitmentIds: write.commitments.map((entry) => entry.next.commitmentId) },
    };
  }

  // ---- shared --------------------------------------------------------------

  /** Offerings the vendor has not enabled. Missing capabilities support nothing. */
  private async unsupportedOfferings(vendorId: string, offeringIds: readonly string[]): Promise<string[]> {
    if (offeringIds.length === 0) return [];
    const capabilities = await this.capabilities.getCapabilities(vendorId);
    const enabled = new Set(capabilities?.packages
      ? capabilities.packages.filter((item) => item.enabled).map((item) => item.packageId)
      : capabilities?.packageIds ?? []);
    return offeringIds.filter((offeringId) => !enabled.has(offeringId));
  }

  private async assertCommunityApproved(vendorId: string, communityId: string, teamId: string): Promise<void> {
    if (!isCoverageApproved(await this.communities.getCoverage(vendorId, communityId))) {
      assertNoTeamConflicts([communityNotApproved(communityId, teamId)]);
    }
  }

  /**
   * Reads the vendor's state, decides, and commits against the ledger version that was read.
   * When another write won, everything is read and checked again.
   */
  private async decide(vendorId: string, actor: Actor, source: LambdaRequest | string | undefined, plan: (state: WorkforceState) => Decision): Promise<{ state: WorkforceState; write: WorkforceWrite }>;
  private async decide(vendorId: string, actor: Actor, source: LambdaRequest | string | undefined, plan: (state: WorkforceState) => Decision | null): Promise<{ state: WorkforceState; write: WorkforceWrite | null }>;
  private async decide(
    vendorId: string,
    actor: Actor,
    source: LambdaRequest | string | undefined,
    plan: (state: WorkforceState) => Decision | null,
  ): Promise<{ state: WorkforceState; write: WorkforceWrite | null }> {
    const correlationId = (typeof source === 'object' ? correlationIdOf(source) : source) ?? randomUUID();
    for (let attempt = 1; ; attempt += 1) {
      const state = await this.repository.loadState(vendorId);
      const decision = plan(state);
      if (!decision) return { state, write: null };
      const { kind, subject, ...rest } = decision;
      const at = this.now().toISOString();
      const changeId = randomUUID();
      const write: WorkforceWrite = {
        ...rest,
        vendorId,
        at,
        expectedLedgerVersion: state.ledgerVersion,
        change: {
          PK: VendorKeyBuilder.vendorPk(vendorId),
          SK: VendorKeyBuilder.workforceChangeSk(at, changeId),
          changeId,
          vendorId,
          kind,
          ...subject,
          commitmentIds: rest.commitments.map((item) => item.next.commitmentId),
          actorId: actor.userId,
          correlationId,
          at,
          entityType: WORKFORCE_CHANGE_ENTITY_TYPE,
        },
      };
      try {
        await this.repository.commit(write);
        this.logger.info({
          event: 'workforce_changed',
          kind,
          vendorId,
          teamId: subject.teamId,
          coverageId: subject.coverageId,
          commitmentIds: write.change.commitmentIds,
          correlationId,
          userId: actor.userId,
          attempt,
        });
        return { state, write };
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
        if (attempt >= MAX_ATTEMPTS) {
          this.logger.warn({ event: 'workforce_change_contention', kind, vendorId, correlationId });
          throw new BaseError('The vendor workforce is being changed by someone else; retry', 409, 'WORKFORCE_CHANGED', undefined, { retryable: true });
        }
      }
    }
  }

  private context(actor: Actor, correlationId: string | undefined): ReplanContext {
    return { actorId: actor.userId, at: this.now().toISOString(), correlationId: correlationId ?? randomUUID(), today: this.today() };
  }

  /** Owner, administrator, or active staff holding the read capability. */
  private async authorize(request: LambdaRequest, action: VendorCapability): Promise<{ vendorId: string; actor: Actor; vendor: VendorDdbItem }> {
    assertActiveVendorRoute(request);
    const vendorId = getVendorId(request);
    const userId = getAuthenticatedUserId(request);
    const vendor = await this.vendors.getVendorById(vendorId);
    if (!vendor) throw new NotFoundError('Vendor not found');
    const isAdmin = isAdminCaller(request);
    if (!isVendorOwner(vendor, userId) && !isAdmin) {
      const memberships = await this.staff.listMembershipsByUserId(userId);
      const membership = memberships.find((item) => item.vendorId === vendorId);
      if (!membership) throw new ForbiddenError('Not authorized to access this vendor');
      assertVendorAction(request, vendor, action, membership);
    }
    return { vendorId, actor: { userId, isAdmin }, vendor };
  }

  private toTeamDto(team: CrewDdbItem, state: WorkforceState, today: string): TeamWorkforceDto {
    return {
      teamId: team.crewId,
      name: team.name,
      status: team.status,
      isDefault: team.isDefault === true,
      revision: team.revision,
      equipmentIds: team.equipmentIds ?? [],
      activeStaffCount: activeStaffCount(team, state.staff, today),
      members: teamMembers(team).map((member) => {
        const person = state.staff.get(member.staffId);
        return { ...member, ...(person?.name ? { name: person.name } : {}), status: person?.status ?? 'INACTIVE', current: isMemberOn(member, today) };
      }),
      communityIds: [...new Set(state.coverages
        .filter((item) => item.teamId === team.crewId && item.status !== TEAM_COVERAGE_STATUS.TERMINATED)
        .map((item) => item.communityId))],
    };
  }
}

/** State with the commitments the write republished. */
function withRevised(state: WorkforceState, write: WorkforceWrite | null): WorkforceState {
  const revised = new Map((write?.commitments ?? []).map((item) => [item.next.commitmentId, item.next]));
  return { ...state, commitments: state.commitments.map((item) => revised.get(item.commitmentId) ?? item) };
}

/** Conflicts that exist only after a change; problems that were there before do not block it. */
function newConflicts(before: readonly TeamConflict[], after: readonly TeamConflict[]): TeamConflict[] {
  const key = (item: TeamConflict) =>
    [item.code, ...[item.teamId, item.conflictingTeamId ?? ''].sort(), ...[item.communityId ?? '', item.conflictingCommunityId ?? ''].sort(), ...item.resources.map((entry) => entry.id)].join('|');
  const known = new Map(before.map((item) => [key(item), item]));
  return after.filter((item) => {
    const old = known.get(key(item));
    return !old || (item.requiredMinutes ?? 0) > (old.requiredMinutes ?? 0);
  });
}

function reducesHours(before: TeamCoverageDdbItem, next: TeamCoverageDdbItem): boolean {
  return before.daysOfWeek.some((day) => !next.daysOfWeek.includes(day)) || next.startTime > before.startTime || next.endTime < before.endTime;
}

function assertCommitmentsAllow(input: {
  before: TeamCoverageDdbItem;
  next: TeamCoverageDdbItem;
  commitments: ReturnType<typeof coverageCommitments>;
  actor: Actor;
  confirmImpact: boolean | undefined;
}): void {
  const { before, next, commitments, actor, confirmImpact } = input;
  if (clockMinutes(next.endTime) <= clockMinutes(next.startTime)) {
    throw new ConflictError('Commitments cannot be served overnight', [
      { code: 'OVERNIGHT_INTERVAL_UNSUPPORTED', field: 'endTime', message: 'Sellable inventory is kept per calendar day' },
    ]);
  }
  const outside = commitments.filter((item) =>
    next.effectiveFrom > item.window.startDate || (next.effectiveTo !== null && next.effectiveTo < item.window.endDate));
  if (outside.length > 0) {
    throw new ConflictError('End or shorten the commitments on this coverage first', outside.map((item) => ({
      code: 'COVERAGE_HAS_COMMITMENTS',
      field: 'effectiveTo',
      message: `Commitment ${item.commitmentId} runs beyond the new validity`,
      commitmentId: item.commitmentId,
    })));
  }
  if (reducesHours(before, next)) {
    if (!actor.isAdmin) throw new ForbiddenError('Only the platform can reduce coverage that carries commitments');
    if (confirmImpact !== true) {
      throw new ConflictError('This takes time away from existing commitments', [{
        code: 'COVERAGE_REDUCTION_NOT_CONFIRMED',
        field: 'confirmImpact',
        message: `${commitments.length} commitment(s) lose hours. Paid visits are kept and reported when they no longer fit. Send confirmImpact true to continue`,
      }]);
    }
  }
}

function communityNotApproved(communityId: string, teamId: string | undefined): TeamConflict {
  return {
    code: TEAM_CONFLICT.COMMUNITY_NOT_APPROVED,
    message: 'The vendor is not approved for this community',
    teamId: teamId ?? '',
    communityId,
    resources: [],
  };
}

function requireCoverage(state: WorkforceState, coverageId: string): TeamCoverageDdbItem {
  const coverage = state.coverages.find((item) => item.coverageId === coverageId);
  if (!coverage) throw new NotFoundError('Team coverage not found');
  return coverage;
}

function assertVersion(coverage: TeamCoverageDdbItem, version: number): void {
  if (coverage.version !== version) {
    throw new ConflictError('The coverage was changed by someone else; reload it', [
      { code: 'VERSION_CONFLICT', field: 'version', message: `Current version is ${coverage.version}` },
    ]);
  }
}

function terminated(): ConflictError {
  return new ConflictError('Terminated coverage cannot be changed', [
    { code: 'COVERAGE_TERMINATED', field: 'coverageId', message: 'Create new coverage instead' },
  ]);
}

function coverageStatusParam(value: unknown): TeamCoverageStatus | undefined {
  if (value === undefined) return undefined;
  if (!Object.values(TEAM_COVERAGE_STATUS).includes(value as TeamCoverageStatus)) {
    throw new ValidationError(`Invalid status. Supported values: ${Object.values(TEAM_COVERAGE_STATUS).join(', ')}`);
  }
  return value as TeamCoverageStatus;
}

function normalizeSchedule(schedule: StaffWorkSchedule): StaffWorkSchedule {
  const sorted = (intervals: TimeInterval[], field: string) => {
    const items = [...intervals].sort((left, right) => (left.startTime < right.startTime ? -1 : 1));
    if (items.some((item, index) => index > 0 && item.startTime < items[index - 1].endTime)) {
      throw new ValidationError(`${field} overlap`, [{ code: 'OVERLAPPING_INTERVALS', field: `workSchedule.${field}`, message: 'Intervals must not overlap' }]);
    }
    return items;
  };
  const workingIntervals = sorted(schedule.workingIntervals, 'workingIntervals');
  const breakIntervals = sorted(schedule.breakIntervals, 'breakIntervals');
  if (breakIntervals.some((item) => !workingIntervals.some((host) => item.startTime >= host.startTime && item.endTime <= host.endTime))) {
    throw new ValidationError('Breaks must fall inside working hours', [
      { code: 'BREAK_OUTSIDE_WORKING_HOURS', field: 'workSchedule.breakIntervals', message: 'Each break must lie inside one working interval' },
    ]);
  }
  return { ...schedule, workingIntervals, breakIntervals };
}

function setOrDelete<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | null | undefined): void {
  if (value === null || value === undefined) delete target[key];
  else target[key] = value;
}

function withoutUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

function changedFields<T extends object>(before: T | null, after: T, fields: Array<keyof T & string>) {
  const changed = fields.filter((field) => JSON.stringify(before?.[field]) !== JSON.stringify(after[field]));
  const pick = (value: T) => Object.fromEntries(changed.filter((field) => value[field] !== undefined).map((field) => [field, value[field]]));
  return { ...(before ? { before: pick(before) } : {}), after: pick(after) };
}

function correlationIdOf(request: LambdaRequest): string | undefined {
  return (request.context as { correlationId?: string } | undefined)?.correlationId;
}

let service: WorkforceService;

export function getWorkforceService() {
  if (!service) {
    service = new WorkforceService();
  }
  return service;
}
