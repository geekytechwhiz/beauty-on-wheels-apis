import { createHash, randomUUID } from 'crypto';

import {
  BaseError,
  ConditionalWriteConflictError,
  ConflictError,
  EntityIdGenerator,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';
import { OPEN_ENDED_SUPPLY_DATE, civilDateInTimezone } from '@api-hub/event-platform';
import { createChildLogger, createLogger } from '@api-hub/observability';

import { RESTRICTED_FUNCTION, assertFunctionNotRestricted } from '../domain/vendor-restriction';
import {
  CAPACITY_CHANGE_STATUS,
  CHANGEABLE_COMMITMENT_STATUSES,
  CapacityChangeRequestDdbItem,
  CapacityChangeRequestResponse,
  CapacityChangeStatus,
  ChangeAwareCommitment,
  ReplacementCoverageDecision,
  SupplyReductionValidator,
  capacityChangeKeys,
  currentSupplyState,
  evaluateApproval,
  evaluateSupplyApproval,
  reductionValidatorWithInventory,
  assertChangeAllowed,
  obligationsOf,
  proposedSupplyState,
  toChangeResponse,
} from '../domain/capacity-change';
import {
  CAPACITY_BUSINESS_TIMEZONE,
  CAPACITY_COMMITMENT_STATUS,
  CapacityCommitmentDdbItem,
  CapacityCommitmentStatus,
  DEFAULT_MAX_VISITS_PER_CREW_PER_DAY,
  ServiceWindow,
  assertCapacityAvailable,
} from '../domain/capacity-commitment';
import {
  CrewMinuteCommitment,
  WorkforceCommitment,
  buildSupplyRecords,
  isCrewMinuteCommitment,
  isWorkforceCommitment,
  toCommitmentSupply,
} from '../domain/commitment-supply';
import { demandOf, findCommittedShortfall, holdingWorkforceCommitments, patternDates, toOpenEnded } from '../domain/team-coverage';
import { TEAM_CONFLICT } from '../domain/team-overlap';
import { CatalogEntityLookup, getCatalogEntityLookup } from '../integrations/catalog-entity-lookup';
import { AvailabilitySupplyImpactClient } from '../integrations/availability-supply-impact';
import {
  CAPACITY_CHANGE_KIND,
  CapacityChangeKind,
  assessSupplyChange,
  calculateCommittedCapacity,
  legacyDailyEnvelope,
} from '../domain/crew-capacity';
import {
  CapacityChangeRequestsRepository,
  CHANGE_APPROVE_TX,
  CHANGE_CREATE_TX,
  getCapacityChangeRequestsRepository,
} from '../repositories/capacity-change-requests.repository';
import { CommitmentSupplyWrite } from '../repositories/commitment-supply-writes';
import { CrewSupplyGuard, assertCrewsFree, getCrewSupplyGuard } from './crew-supply-guard';
import {
  CapacityProposalsRepository,
  getCapacityProposalsRepository,
} from '../repositories/capacity-proposals.repository';
import { CrewRepository, getCrewRepository } from '../repositories/crew.repository';
import { VendorsRepository, getVendorsRepository } from '../repositories/vendors.repository';
import { WorkforceRepository, getWorkforceRepository } from '../repositories/workforce.repository';
import {
  ApproveCapacityChangeSchema,
  CreateCapacityChangeRequestSchema,
  RejectCapacityChangeSchema,
  parseBody,
} from '../schemas/capacity-change-requests.schema';
import { assertAdminAccess } from '../utils/helpers/authorization';
import { assertVendorManager } from '../utils/helpers/vendor-manager';
import { getIdempotencyKey, getPathParam, getVendorId } from '../utils/helpers/vendor-request';

const baseLogger = createLogger({ service: 'capacity-change-requests', redactPII: true });

function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function conflict(code: string, message: string): BaseError {
  return new BaseError(message, 409, code, undefined, { retryable: false });
}

/**
 * Capacity-change requests are a separate resource from issues. While one is PENDING the
 * commitment is CHANGE_PENDING and its quantity is unchanged. Only an admin approval moves
 * the quantity, and only after the sold obligations are checked.
 */
export class CapacityChangeRequestsService {
  private readonly logger = createChildLogger(baseLogger, { service: 'CapacityChangeRequestsService' });

  constructor(
    private readonly requests: CapacityChangeRequestsRepository = getCapacityChangeRequestsRepository(),
    private readonly capacity: Pick<CapacityProposalsRepository, 'getCommitment' | 'getLedger' | 'listCommitments'> = getCapacityProposalsRepository(),
    private readonly vendors: Pick<VendorsRepository, 'getVendorById'> = getVendorsRepository(),
    private readonly crews: Pick<CrewRepository, 'listAllCrews'> = getCrewRepository(),
    private readonly now: () => Date = () => new Date(),
    private readonly crewSupply: Pick<CrewSupplyGuard, 'assertCrewsAssignable' | 'assertOfferingsSupported' | 'assertClearOfTeamCoverage'> = getCrewSupplyGuard(),
    private readonly reductionValidator: SupplyReductionValidator = reductionValidatorWithInventory(new AvailabilitySupplyImpactClient()),
    private readonly workforce: Pick<WorkforceRepository, 'loadState'> = getWorkforceRepository(),
    private readonly catalog: Pick<CatalogEntityLookup, 'packageWorkload'> = getCatalogEntityLookup(),
  ) {}

  async create(request: LambdaRequest): Promise<CapacityChangeRequestResponse> {
    const vendorId = getVendorId(request);
    const vendor = await this.vendors.getVendorById(vendorId);
    if (!vendor) throw new NotFoundError('Vendor not found');
    const { userId, isAdmin } = assertVendorManager(request, vendor);
    const key = getIdempotencyKey(request);
    const body = parseBody(CreateCapacityChangeRequestSchema, request.body);

    const requestHash = hashOf({ vendorId, ...body });
    const existing = await this.requests.getIdempotency(vendorId, key);
    if (existing) return this.replay(existing, requestHash);
    if (!isAdmin) assertFunctionNotRestricted(vendor, RESTRICTED_FUNCTION.CAPACITY_CHANGES);

    const commitment = await this.capacity.getCommitment(vendorId, body.commitmentId) as ChangeAwareCommitment | null;
    if (!commitment) throw new NotFoundError('Capacity commitment not found');
    if (commitment.status === CAPACITY_COMMITMENT_STATUS.CHANGE_PENDING || commitment.pendingChangeRequestId) {
      throw conflict('CHANGE_ALREADY_PENDING', 'This commitment already has a pending change request');
    }
    if (!CHANGEABLE_COMMITMENT_STATUSES.includes(commitment.status)) {
      throw conflict('COMMITMENT_NOT_CHANGEABLE', `A ${commitment.status} commitment cannot be changed`);
    }
    const crewMinute = isCrewMinuteCommitment(commitment);
    if ((body.requestedTerms || body.requestedEffectiveTo !== undefined) && !crewMinute) {
      throw new ValidationError('Terms and validity changes need a crew-minute commitment', [{
        code: 'TERMS_CHANGE_NOT_SUPPORTED',
        field: 'requestedTerms',
        message: 'Legacy commitments only support requestedQuantity or cancel',
      }]);
    }
    const requestedEffectiveTo = body.requestedEffectiveTo === null ? OPEN_ENDED_SUPPLY_DATE : body.requestedEffectiveTo;
    const requestedQuantity = body.requestedQuantity ?? commitment.quantity;
    if (crewMinute) assertChangeAllowed(commitment, { requestedTerms: body.requestedTerms, requestedEffectiveTo });
    const preview = body.cancel
      ? { changeKinds: [CAPACITY_CHANGE_KIND.CANCELLED], reducesSupply: true }
      : crewMinute
        ? assessSupplyChange(
          currentSupplyState(commitment),
          proposedSupplyState(commitment, { requestedTerms: body.requestedTerms, requestedEffectiveTo, requestedQuantity }),
        )
        : undefined;
    const unchanged = !body.cancel
      && (preview ? preview.changeKinds.length === 0 : requestedQuantity === commitment.quantity);
    if (unchanged) {
      throw new ValidationError(
        body.requestedTerms || body.requestedEffectiveTo
          ? 'The requested change leaves the commitment unchanged'
          : 'requestedQuantity equals the current quantity',
      );
    }

    const nowIso = this.now().toISOString();
    const requestId = EntityIdGenerator.CapacityChangeRequestId();
    const item: CapacityChangeRequestDdbItem = {
      PK: capacityChangeKeys.pk(vendorId),
      SK: capacityChangeKeys.sk(requestId),
      GSI1PK: capacityChangeKeys.gsi1Pk(),
      GSI1SK: capacityChangeKeys.gsi1Sk(CAPACITY_CHANGE_STATUS.PENDING, nowIso, requestId),
      requestId,
      vendorId,
      commitmentId: commitment.commitmentId,
      currentQuantity: commitment.quantity,
      requestedQuantity,
      ...(body.requestedTerms ? { requestedTerms: body.requestedTerms } : {}),
      ...(requestedEffectiveTo ? { requestedEffectiveTo } : {}),
      ...(body.cancel ? { cancel: true } : {}),
      ...(crewMinute ? { commitmentVersionAtRequest: commitment.commitmentVersion } : {}),
      ...(preview ? { changeKinds: preview.changeKinds, reducesSupply: preview.reducesSupply } : {}),
      reason: body.reason,
      status: CAPACITY_CHANGE_STATUS.PENDING,
      commitmentStatusBefore: commitment.status,
      createdBy: userId,
      history: [{
        at: nowIso,
        actorId: userId,
        actorRole: isAdmin ? 'ADMIN' : 'VENDOR',
        action: 'REQUESTED',
        note: body.reason,
      }],
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      entityType: 'CapacityChangeRequest',
    };
    try {
      await this.requests.createRequest({
        item,
        idempotency: { key, requestHash },
        expectedCommitmentQuantity: commitment.quantity,
        updatedAt: nowIso,
        communityId: commitment.communityId,
        windowStartDate: commitment.window.startDate,
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        if (error.failedTransactItemIndexes?.includes(CHANGE_CREATE_TX.IDEMPOTENCY)) {
          const raced = await this.requests.getIdempotency(vendorId, key);
          if (raced) return this.replay(raced, requestHash);
        }
        throw conflict(
          'COMMITMENT_CHANGED',
          'The commitment changed or already has a pending change request; reload and retry',
        );
      }
      throw error;
    }
    this.logger.info({
      event: 'capacity_change_requested',
      requestId,
      vendorId,
      commitmentId: commitment.commitmentId,
      currentQuantity: commitment.quantity,
      requestedQuantity,
      changeKinds: preview?.changeKinds,
    });
    return toChangeResponse(item);
  }

  async list(request: LambdaRequest): Promise<{ items: CapacityChangeRequestResponse[] }> {
    const vendorId = getVendorId(request);
    const vendor = await this.vendors.getVendorById(vendorId);
    if (!vendor) throw new NotFoundError('Vendor not found');
    assertVendorManager(request, vendor);
    const items = await this.requests.listVendorRequests(vendorId);
    return { items: items.map(toChangeResponse) };
  }

  async opsList(request: LambdaRequest): Promise<{
    items: CapacityChangeRequestResponse[];
    pagination: {
      limitPerStatus: number;
      returned: number;
      mayHaveMore: boolean;
      total: number | null;
      totalAvailability: 'complete' | 'unavailable';
      reason: string;
    };
  }> {
    const started = Date.now();
    const adminId = assertAdminAccess(request);
    const raw = (request.params?.status ?? request.query?.status) as string | undefined;
    const statuses = raw ? [parseStatus(raw)] : [CAPACITY_CHANGE_STATUS.PENDING];
    const limit = 100;
    const pages = await Promise.all(statuses.map((status) => this.requests.listByStatus(status, limit)));
    const items = pages.flat().map(toChangeResponse);
    const mayHaveMore = pages.some((page) => page.length >= limit);
    this.logger.info({
      event: 'ops_capacity_change_requests_listed',
      correlationId: (request.context as { correlationId?: string } | undefined)?.correlationId,
      service: 'vendor-service',
      operation: 'GET /ops/capacity-change-requests',
      outcome: 'success',
      durationMs: Date.now() - started,
      count: items.length,
      actorId: adminId,
      mayHaveMore,
    });
    return {
      items,
      pagination: {
        limitPerStatus: limit,
        returned: items.length,
        mayHaveMore,
        total: mayHaveMore ? null : items.length,
        totalAvailability: mayHaveMore ? 'unavailable' : 'complete',
        reason: mayHaveMore
          ? 'Each status read is capped at 100. returned is not the population.'
          : 'Every matching status read finished under the cap, so total is the population for the selected statuses.',
      },
    };
  }

  async approve(request: LambdaRequest): Promise<CapacityChangeRequestResponse> {
    const adminId = assertAdminAccess(request);
    getIdempotencyKey(request);
    const body = parseBody(ApproveCapacityChangeSchema, request.body);
    const change = await this.requireRequest(getPathParam(request, 'requestId'));
    if (change.status === CAPACITY_CHANGE_STATUS.APPROVED) return toChangeResponse(change);
    this.assertPending(change);

    // Ledger first, then commitments: a concurrent write fails the ledger/commitment conditions.
    const ledger = await this.capacity.getLedger(change.vendorId);
    const commitment = await this.capacity.getCommitment(change.vendorId, change.commitmentId) as ChangeAwareCommitment | null;
    if (!commitment) throw new NotFoundError('Capacity commitment not found');
    if (commitment.status !== CAPACITY_COMMITMENT_STATUS.CHANGE_PENDING
      || commitment.pendingChangeRequestId !== change.requestId) {
      throw conflict('COMMITMENT_STATE_MISMATCH', 'Commitment is not waiting on this change request');
    }

    const nowIso = this.now().toISOString();
    // Never silently reduce: sold obligations are read from the commitment just now.
    const outcome = isCrewMinuteCommitment(commitment)
      ? await this.planSupplyApproval(commitment, change, body.replacementCoverageDecision, {
        actorId: adminId,
        at: nowIso,
        correlationId: correlationIdOf(request),
      })
      : await this.planLegacyApproval(commitment, change, body.replacementCoverageDecision);

    const noteText = body.note ?? body.replacementCoverageDecision?.note;
    const next: CapacityChangeRequestDdbItem = {
      ...change,
      GSI1SK: capacityChangeKeys.gsi1Sk(CAPACITY_CHANGE_STATUS.APPROVED, change.createdAt, change.requestId),
      status: CAPACITY_CHANGE_STATUS.APPROVED,
      ...(outcome.decision ? { replacementCoverageDecision: outcome.decision } : {}),
      ...(outcome.changeKinds ? { changeKinds: outcome.changeKinds, reducesSupply: outcome.reducesSupply } : {}),
      soldQuantityAtDecision: commitment.reservedSoldQuantity,
      claimedQuantityAtDecision: commitment.claimedPeriodQuantity ?? 0,
      decidedBy: adminId,
      decidedAt: nowIso,
      ...(noteText ? { decisionNote: noteText } : {}),
      history: [...change.history, {
        at: nowIso,
        actorId: adminId,
        actorRole: 'ADMIN',
        action: 'APPROVED',
        ...(noteText ? { note: noteText } : {}),
      }],
      version: change.version + 1,
      updatedAt: nowIso,
    };
    try {
      await this.requests.approve({
        item: next,
        expectedVersion: change.version,
        expectedQuantity: commitment.quantity,
        expectedSoldQuantity: commitment.reservedSoldQuantity,
        ...(outcome.guardClaims ? { expectedClaimedQuantity: commitment.claimedPeriodQuantity ?? 0 } : {}),
        newQuantity: outcome.newQuantity,
        newStatus: outcome.newStatus,
        salesBlocked: outcome.salesBlocked,
        expectedLedgerVersion: ledger?.version ?? 0,
        communityId: commitment.communityId,
        windowStartDate: commitment.window.startDate,
        ...(outcome.supply ? { supply: outcome.supply } : {}),
      });
    } catch (error) {
      if (
        error instanceof ConditionalWriteConflictError
        && (error.failedTransactItemIndexes ?? []).some((index) => index >= CHANGE_APPROVE_TX.CREW_CHECKS_FROM)
      ) {
        throw conflict('CREW_NOT_ACTIVE', 'An assigned crew is no longer ACTIVE; reload crews and retry');
      }
      if (error instanceof ConditionalWriteConflictError) {
        throw new ConflictError('Commitment or request changed during approval (sold quantity may have moved); re-check and retry');
      }
      throw error;
    }
    this.logger.info({
      event: 'capacity_change_approved',
      requestId: change.requestId,
      vendorId: change.vendorId,
      commitmentId: change.commitmentId,
      from: commitment.quantity,
      to: outcome.newQuantity,
      status: outcome.newStatus,
      sold: commitment.reservedSoldQuantity,
      claimed: commitment.claimedPeriodQuantity ?? 0,
      changeKinds: outcome.changeKinds,
      commitmentVersion: outcome.supply?.next.commitmentVersion,
      eventId: outcome.supply?.write.outbox.eventId,
      correlationId: outcome.supply?.write.outbox.correlationId,
      coverageDecision: outcome.decision?.decision,
      by: adminId,
    });
    return toChangeResponse(next);
  }

  /** Legacy (schemaVersion 1) commitments: quantity changes and cancellation. */
  private async planLegacyApproval(
    commitment: ChangeAwareCommitment,
    change: CapacityChangeRequestDdbItem,
    decision: ReplacementCoverageDecision | undefined,
  ): Promise<ApprovalPlan> {
    if (change.cancel) {
      const atRisk = await this.reductionValidator.obligationsAtRisk({
        commitment,
        obligations: obligationsOf(commitment),
        reducesSupply: true,
        cancel: true,
        requestedQuantity: commitment.quantity,
      });
      return {
        ...evaluateSupplyApproval({ atRisk, decision }),
        newQuantity: commitment.quantity,
        newStatus: CAPACITY_COMMITMENT_STATUS.CANCELLED,
        guardClaims: true,
      };
    }
    const outcome = evaluateApproval({
      currentQuantity: commitment.quantity,
      requestedQuantity: change.requestedQuantity,
      reservedSoldQuantity: commitment.reservedSoldQuantity,
      decision,
    });
    if (change.requestedQuantity > commitment.quantity) {
      await this.assertCanGrow(commitment, change.requestedQuantity, commitment.window);
    }
    return { ...outcome, guardClaims: false };
  }

  /**
   * Crew-minute commitments: merge and re-validate terms against the live commitment,
   * re-check crews, offerings and crew overlap, gate reductions on obligations, and
   * build the next immutable supply version with its outbox event.
   */
  private async planSupplyApproval(
    commitment: CrewMinuteCommitment,
    change: CapacityChangeRequestDdbItem,
    decision: ReplacementCoverageDecision | undefined,
    context: { actorId: string; at: string; correlationId: string },
  ): Promise<ApprovalPlan> {
    const before = currentSupplyState(commitment);
    const after = change.cancel
      ? { ...before, terms: commitment.capacityTerms }
      : proposedSupplyState(commitment, change);
    const assessment = change.cancel
      ? { changeKinds: [CAPACITY_CHANGE_KIND.CANCELLED], reducesSupply: true }
      : assessSupplyChange(before, after);
    if (!change.cancel && assessment.changeKinds.length === 0) {
      throw conflict('CHANGE_NO_LONGER_APPLIES', 'The commitment already matches the requested change');
    }

    const workforceBased = isWorkforceCommitment(commitment);
    const window = {
      startDate: after.effectiveFrom,
      endDate: after.effectiveTo,
      ...legacyDailyEnvelope(after.terms),
    };
    if (!change.cancel) {
      if (!workforceBased) await this.crewSupply.assertCrewsAssignable(commitment.vendorId, after.terms.crewIds);
      const addedOfferings = after.terms.supportedOfferingIds
        .filter((id) => !commitment.capacityTerms.supportedOfferingIds.includes(id));
      if (addedOfferings.length > 0) {
        await this.crewSupply.assertOfferingsSupported(commitment.vendorId, addedOfferings);
        if (workforceBased) after.terms.workload = await this.catalog.packageWorkload(after.terms.supportedOfferingIds);
      }
      const others = await this.capacity.listCommitments(commitment.vendorId);
      assertCrewsFree({
        commitmentId: commitment.commitmentId,
        communityId: commitment.communityId,
        effectiveFrom: after.effectiveFrom,
        effectiveTo: after.effectiveTo,
        terms: after.terms,
      }, others);
      const legacyGrowth = !workforceBased && (change.requestedQuantity > commitment.quantity
        || assessment.changeKinds.some((kind) => LEGACY_WINDOW_GROWTH.includes(kind)));
      if (legacyGrowth) {
        await this.assertCanGrow(commitment, change.requestedQuantity, window, others);
      }
    }

    const newStatus = change.cancel
      ? CAPACITY_COMMITMENT_STATUS.CANCELLED
      : assessment.reducesSupply
        ? CAPACITY_COMMITMENT_STATUS.REDUCED
        : CAPACITY_COMMITMENT_STATUS.ACTIVE;
    const newQuantity = change.cancel ? commitment.quantity : change.requestedQuantity;
    const proposed: CrewMinuteCommitment = {
      ...commitment,
      status: newStatus,
      quantity: newQuantity,
      commitmentVersion: commitment.commitmentVersion + 1,
      capacityTerms: after.terms,
      capacitySummary: calculateCommittedCapacity(after.terms, after),
      window,
      updatedAt: context.at,
    };
    if (!change.cancel && !workforceBased) {
      await this.crewSupply.assertClearOfTeamCoverage(proposed, this.today());
    }
    if (!change.cancel && isWorkforceCommitment(proposed)) await this.assertTeamCanDeliver(commitment, proposed);
    const atRisk = await this.reductionValidator.obligationsAtRisk({
      commitment,
      obligations: obligationsOf(commitment),
      reducesSupply: assessment.reducesSupply,
      cancel: change.cancel === true,
      requestedQuantity: change.requestedQuantity,
      proposedSupply: toCommitmentSupply(proposed),
    });
    const gate = evaluateSupplyApproval({ atRisk, decision });
    const nextCommitment: CrewMinuteCommitment = {
      ...proposed,
      salesBlocked: commitment.salesBlocked === true || gate.salesBlocked,
    };
    const records = buildSupplyRecords({
      commitment: nextCommitment,
      previousCommitmentVersion: commitment.commitmentVersion,
      changeKinds: assessment.changeKinds,
      changeRequestId: change.requestId,
      actorId: context.actorId,
      at: context.at,
      correlationId: context.correlationId,
    });
    return {
      ...gate,
      newQuantity,
      newStatus,
      changeKinds: assessment.changeKinds,
      reducesSupply: assessment.reducesSupply,
      guardClaims: assessment.reducesSupply || change.cancel === true,
      supply: {
        expectedCommitmentVersion: commitment.commitmentVersion,
        next: nextCommitment,
        // Cancellation releases crews, so it must not depend on them still being ACTIVE.
        write: { ...records, crewIds: change.cancel || workforceBased ? [] : after.terms.crewIds },
      },
    };
  }

  async reject(request: LambdaRequest): Promise<CapacityChangeRequestResponse> {
    const adminId = assertAdminAccess(request);
    getIdempotencyKey(request);
    const body = parseBody(RejectCapacityChangeSchema, request.body);
    const change = await this.requireRequest(getPathParam(request, 'requestId'));
    if (change.status === CAPACITY_CHANGE_STATUS.REJECTED) return toChangeResponse(change);
    this.assertPending(change);

    const nowIso = this.now().toISOString();
    const next: CapacityChangeRequestDdbItem = {
      ...change,
      GSI1SK: capacityChangeKeys.gsi1Sk(CAPACITY_CHANGE_STATUS.REJECTED, change.createdAt, change.requestId),
      status: CAPACITY_CHANGE_STATUS.REJECTED,
      decidedBy: adminId,
      decidedAt: nowIso,
      decisionNote: body.reason,
      history: [...change.history, {
        at: nowIso,
        actorId: adminId,
        actorRole: 'ADMIN',
        action: 'REJECTED',
        note: body.reason,
      }],
      version: change.version + 1,
      updatedAt: nowIso,
    };
    const commitment = await this.capacity.getCommitment(change.vendorId, change.commitmentId);
    if (!commitment) throw new NotFoundError('Capacity commitment not found');
    try {
      await this.requests.reject({
        item: next,
        expectedVersion: change.version,
        communityId: commitment.communityId,
        windowStartDate: commitment.window.startDate,
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        throw new ConflictError('Request or commitment changed concurrently; reload and retry');
      }
      throw error;
    }
    this.logger.info({
      event: 'capacity_change_rejected',
      requestId: change.requestId,
      vendorId: change.vendorId,
      commitmentId: change.commitmentId,
      by: adminId,
    });
    return toChangeResponse(next);
  }

  private async requireRequest(requestId: string): Promise<CapacityChangeRequestDdbItem> {
    const change = await this.requests.getRequestById(requestId);
    if (!change) throw new NotFoundError('Capacity change request not found');
    return change;
  }

  private assertPending(change: CapacityChangeRequestDdbItem): void {
    if (change.status !== CAPACITY_CHANGE_STATUS.PENDING) {
      throw conflict('CHANGE_ALREADY_DECIDED', `Request is already ${change.status}`);
    }
  }

  private async replay(
    existing: { requestHash: string; requestId: string; vendorId: string },
    requestHash: string,
  ): Promise<CapacityChangeRequestResponse> {
    if (existing.requestHash !== requestHash) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request');
    }
    const found = await this.requests.getRequest(existing.vendorId, existing.requestId);
    if (!found) throw new NotFoundError('Capacity change request not found');
    return toChangeResponse(found);
  }

  private today(): string {
    return civilDateInTimezone(this.now(), CAPACITY_BUSINESS_TIMEZONE);
  }

  /** A workforce-based commitment may only grow into time its coverage and team really have. */
  private async assertTeamCanDeliver(current: CrewMinuteCommitment, proposed: WorkforceCommitment): Promise<void> {
    const state = await this.workforce.loadState(proposed.vendorId);
    const { coverageId, teamId } = proposed.capacityTerms.workforce;
    const coverage = state.coverages.find((item) => item.coverageId === coverageId);
    const until = toOpenEnded(proposed.window.endDate);
    if (coverage && coverage.effectiveTo !== null && (until === null || until > coverage.effectiveTo)) {
      throw conflict('COVERAGE_ENDS_EARLIER', `The team coverage ends on ${coverage.effectiveTo}; extend it first`);
    }
    const grows = proposed.quantity > current.quantity
      || proposed.capacityTerms.operationalBufferPercent > current.capacityTerms.operationalBufferPercent
      || JSON.stringify(proposed.capacityTerms.workload) !== JSON.stringify(current.capacityTerms.workload);
    const team = state.teams.find((item) => item.crewId === teamId);
    if (!grows || !team) return;
    const today = this.today();
    const demands = [
      ...holdingWorkforceCommitments(state.commitments, today).filter((item) =>
        item.commitmentId !== proposed.commitmentId
        && item.capacityTerms.workforce.teamId === teamId
        && item.communityId === proposed.communityId),
      proposed,
    ].map(demandOf).filter((demand): demand is NonNullable<typeof demand> => demand !== null);
    const shortfall = findCommittedShortfall(demands, patternDates({ from: proposed.window.startDate, to: proposed.window.endDate, team, today }));
    if (shortfall) {
      throw conflict(
        TEAM_CONFLICT.COMMITTED_CAPACITY_SHORTFALL,
        `On ${shortfall.date} ${shortfall.unplacedVisits} of the committed visits do not fit into the team's ${shortfall.availableMinutes} planned minutes`,
      );
    }
  }

  /** Growing a commitment must still fit the vendor's crew capacity, like a new commitment. */
  private async assertCanGrow(
    commitment: CapacityCommitmentDdbItem,
    requestedQuantity: number,
    window: ServiceWindow,
    knownCommitments?: CapacityCommitmentDdbItem[],
  ): Promise<void> {
    const [commitments, crews] = await Promise.all([
      knownCommitments ?? this.capacity.listCommitments(commitment.vendorId),
      this.crews.listAllCrews(commitment.vendorId),
    ]);
    const activeCrewCount = crews.filter((crew) => crew.status === 'ACTIVE').length;
    assertCapacityAvailable({
      commitments: commitments.filter((item) => item.commitmentId !== commitment.commitmentId && !isWorkforceCommitment(item)),
      window,
      quantity: requestedQuantity,
      activeCrewCount,
      maxVisitsPerCrewPerDay: DEFAULT_MAX_VISITS_PER_CREW_PER_DAY,
    });
  }
}

/** Change kinds that can widen the legacy window/days the aggregate slot check covers. */
const LEGACY_WINDOW_GROWTH: readonly CapacityChangeKind[] = [
  CAPACITY_CHANGE_KIND.VALIDITY_EXTENDED,
  CAPACITY_CHANGE_KIND.WORKING_DAYS_CHANGED,
  CAPACITY_CHANGE_KIND.HOURS_INCREASED,
];

interface ApprovalPlan {
  newQuantity: number;
  newStatus: CapacityCommitmentStatus;
  salesBlocked: boolean;
  decision?: ReplacementCoverageDecision;
  changeKinds?: CapacityChangeKind[];
  reducesSupply?: boolean;
  /** Also require claimedPeriodQuantity unchanged at commit (reductions and cancellations). */
  guardClaims: boolean;
  supply?: {
    expectedCommitmentVersion: number;
    next: CrewMinuteCommitment;
    write: CommitmentSupplyWrite;
  };
}

function correlationIdOf(request: LambdaRequest): string {
  const context = request.context as { correlationId?: string } | undefined;
  return context?.correlationId ?? randomUUID();
}

function parseStatus(value: string): CapacityChangeStatus {
  if (value === 'PENDING' || value === 'APPROVED' || value === 'REJECTED') return value;
  throw new ValidationError('status must be PENDING, APPROVED, or REJECTED');
}

let service: CapacityChangeRequestsService;

export function getCapacityChangeRequestsService(): CapacityChangeRequestsService {
  if (!service) service = new CapacityChangeRequestsService();
  return service;
}
