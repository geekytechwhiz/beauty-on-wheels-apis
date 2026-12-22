import { randomUUID } from 'node:crypto';

import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import {
  ACTIVATION_STATE,
  ACTIVATION_STRATEGY,
  CAPACITY_ENGINE,
  NEW_SALES_ENGINE,
  canTransition,
  crewDependencyClosure,
  evaluateGates,
  legacySalesOpen,
  routeOperation,
  v2SalesOpen,
  type ActivationEvidence,
  type ActivationState,
  type ActivationStrategy,
  type CapacityActivationScope,
  type CapacityEngine,
  type EngineRoute,
  type GateResult,
} from '../domain/activation';
import { addCalendarMonths, addDays, minDate } from '../domain/calendar';
import { CONFLICT_STATUS, INVENTORY_MODE } from '../domain/constants';
import type { FreshInitAssessment } from '../domain/fresh-init';
import type { CapacityPool } from '../domain/records';
import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import { bookingObligationsProviderFromEnv, type BookingObligationsProvider } from '../integrations/booking-obligations.client';
import {
  MIGRATION_RUN_STATUS,
  getCapacityActivationRepository,
  type CapacityActivationRepository,
} from '../repositories/capacity-activation.repository';
import type { TransactAction } from '../repositories/capacity-inventory.repository';
import { optionalText, requiredText } from './allocation-planning.service';
import { systemClock, type Clock } from './capacity-generation.service';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';
import { FreshInitAssessmentService, type ScopeCapacityFacts } from './fresh-init-assessment.service';
import { ReservationAuditService } from './reservation-audit.service';

const logger = createLogger({ service: 'availability-capacity-activation', redactPII: true });

/** One transaction carries scope META, history, community and vendor pointers and every pool fence. */
const MAX_SCOPE_POOLS = 80;
const MAX_SCOPE_COMMUNITIES = 15;
const MAX_TRANSACT_ITEMS = 100;
const SCOPE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;

export interface ScopeView extends CapacityActivationScope {
  newSalesEngine: CapacityEngine | 'closed';
}

function toView(scope: CapacityActivationScope): ScopeView {
  return { ...scope, newSalesEngine: NEW_SALES_ENGINE[scope.state] };
}

function textList(value: unknown, field: string, max: number): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `${field} must list 1..${max} ids`);
  }
  const items = value.map((item) => requiredText(item, field));
  if (new Set(items).size !== items.length) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `${field} contains duplicates`);
  return [...items].sort();
}

/**
 * Activation registry. State changes and pool fences commit atomically, so a
 * pause or engine switch stops V2 holds at the next chunk instead of racing a
 * deployment flag. Gates are evaluated server-side from stored evidence;
 * callers cannot assert them.
 */
export class CapacityActivationService {
  private readonly audit: ReservationAuditService;
  private readonly freshInit: FreshInitAssessmentService;

  constructor(
    private readonly repository: CapacityActivationRepository = getCapacityActivationRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    bookings: BookingObligationsProvider | undefined = bookingObligationsProviderFromEnv(),
    private readonly newId: () => string = randomUUID,
  ) {
    this.audit = new ReservationAuditService(repository, config, clock);
    this.freshInit = new FreshInitAssessmentService(repository, bookings, config, clock);
  }

  private nowIso(): string {
    return this.clock.now().toISOString();
  }

  async getScope(scopeId: unknown): Promise<ScopeView> {
    return toView(await this.require(requiredText(scopeId, 'scopeId')));
  }

  private async require(scopeId: string): Promise<CapacityActivationScope> {
    const scope = await this.repository.getScope(scopeId);
    if (!scope) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Activation scope ${scopeId} not found`);
    return scope;
  }

  /** Engine for an operation. Existing records pass their pinned engine; new sales follow the scope. */
  /**
   * With `vendorId`, a vendor claimed by a scope that does not own the
   * community may only sell legacy while that scope still sells legacy;
   * otherwise the sale is closed, so a second ledger never spends the same crews.
   */
  async resolveRoute(input: { communityId?: unknown; vendorId?: unknown; pinnedEngine?: unknown }): Promise<EngineRoute> {
    const communityId = requiredText(input.communityId, 'communityId');
    const vendorId = optionalText(input.vendorId, 'vendorId');
    const pinned = optionalText(input.pinnedEngine, 'pinnedEngine');
    if (pinned !== undefined && pinned !== CAPACITY_ENGINE.LEGACY && pinned !== CAPACITY_ENGINE.V2) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'pinnedEngine must be "legacy" or "v2"');
    }
    const [scopeId, vendorScopeId] = await Promise.all([
      this.repository.getScopeIdForCommunity(communityId),
      vendorId ? this.repository.getScopeIdForVendor(vendorId) : Promise.resolve(null),
    ]);
    const scope = scopeId ? await this.repository.getScope(scopeId) : null;
    let route = routeOperation(scope, pinned as CapacityEngine | undefined);
    if (!pinned && vendorScopeId && vendorScopeId !== scopeId) {
      const vendorScope = await this.repository.getScope(vendorScopeId);
      if (vendorScope && !(legacySalesOpen(vendorScope.state) && route.engine === CAPACITY_ENGINE.LEGACY)) {
        route = { engine: 'closed', scopeId: vendorScope.scopeId, state: vendorScope.state, activationVersion: vendorScope.activationVersion };
      }
    }
    if (route.engine === 'closed') recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_ROUTING_REJECTED);
    return route;
  }

  async createScope(input: {
    scopeId?: unknown;
    communityIds?: unknown;
    vendorIds?: unknown;
    capacityPoolIds?: unknown;
    strategy?: unknown;
    actor?: unknown;
  }): Promise<ScopeView> {
    const scopeId = requiredText(input.scopeId, 'scopeId');
    if (!SCOPE_ID.test(scopeId)) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'scopeId must be 3..64 url-safe characters');
    const communityIds = textList(input.communityIds, 'communityIds', MAX_SCOPE_COMMUNITIES);
    const vendorIds = textList(input.vendorIds, 'vendorIds', MAX_SCOPE_COMMUNITIES);
    const capacityPoolIds = textList(input.capacityPoolIds, 'capacityPoolIds', MAX_SCOPE_POOLS);
    const strategy = requiredText(input.strategy, 'strategy') as ActivationStrategy;
    if (!(Object.values(ACTIVATION_STRATEGY) as string[]).includes(strategy)) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'strategy must be "freshInit" or "legacyMigration"');
    }
    const actor = requiredText(input.actor, 'actor');
    if (2 + communityIds.length + vendorIds.length + capacityPoolIds.length > MAX_TRANSACT_ITEMS) {
      throw capacityError(
        CAPACITY_ERROR.VALIDATION_ERROR,
        `communities + vendors + pools must not exceed ${MAX_TRANSACT_ITEMS - 2} so the scope commits in one transaction`,
      );
    }

    const pools = await this.loadPools(capacityPoolIds);
    const timezones = new Set(pools.map((pool) => pool.timezone));
    if (timezones.size !== 1) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'All scope pools must share one planning timezone');
    for (const pool of pools) {
      if (!communityIds.includes(pool.communityId) || !vendorIds.includes(pool.vendorId)) {
        throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Pool ${pool.capacityPoolId} is outside the scope's communities or vendors`);
      }
    }

    const now = this.nowIso();
    const scope: CapacityActivationScope = {
      scopeId,
      state: ACTIVATION_STATE.LEGACY,
      strategy,
      salesEngine: NEW_SALES_ENGINE[ACTIVATION_STATE.LEGACY],
      activationVersion: 1,
      communityIds,
      vendorIds,
      capacityPoolIds,
      timezone: [...timezones][0],
      updatedBy: actor,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.repository.transact([
        this.repository.scopePutAction(scope, null),
        ...communityIds.map((communityId) => this.repository.communityPointerAction(communityId, scopeId)),
        ...vendorIds.map((vendorId) => this.repository.vendorPointerAction(vendorId, scopeId)),
        ...this.fenceActions(scope, now),
        this.repository.historyPutAction({
          scopeId,
          sequence: 1,
          fromState: null,
          toState: scope.state,
          activationVersion: scope.activationVersion,
          actor,
          at: now,
        }),
      ]);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        throw capacityError(
          CAPACITY_ERROR.ACTIVATION_TRANSITION_INVALID,
          'Scope already exists, or a community, vendor or pool already belongs to another scope',
        );
      }
      throw error;
    }
    logger.info({ event: 'capacity_activation_scope_created', scopeId, pools: capacityPoolIds.length, strategy });
    return toView(scope);
  }

  /** Links the migration run whose verification gates activation. */
  async attachMigration(input: { scopeId?: unknown; migrationId?: unknown; actor?: unknown }): Promise<ScopeView> {
    const scope = await this.require(requiredText(input.scopeId, 'scopeId'));
    if (scope.strategy !== ACTIVATION_STRATEGY.LEGACY_MIGRATION) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Only legacy-migration scopes attach a migration run; fresh-init scopes record a fresh-init assessment');
    }
    const migrationId = requiredText(input.migrationId, 'migrationId');
    const run = await this.repository.getMigrationRun(migrationId);
    if (!run || run.scopeId !== scope.scopeId) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Migration run does not belong to this scope');
    const next = { ...scope, migrationId, updatedBy: requiredText(input.actor, 'actor'), version: scope.version + 1, updatedAt: this.nowIso() };
    await this.repository.transact([this.repository.scopePutAction(next, scope.version)]);
    return toView(next);
  }

  async transition(input: {
    scopeId?: unknown;
    toState?: unknown;
    actor?: unknown;
    reason?: unknown;
    expectedVersion?: unknown;
    approvedBy?: unknown;
  }): Promise<ScopeView & { gateResults?: GateResult[] }> {
    const scope = await this.require(requiredText(input.scopeId, 'scopeId'));
    const toState = requiredText(input.toState, 'toState') as ActivationState;
    const actor = requiredText(input.actor, 'actor');
    const reason = optionalText(input.reason, 'reason');
    if (input.expectedVersion !== undefined && input.expectedVersion !== scope.version) {
      throw capacityError(CAPACITY_ERROR.ACTIVATION_TRANSITION_INVALID, 'Scope changed since it was read', { version: scope.version });
    }
    if (!(Object.values(ACTIVATION_STATE) as string[]).includes(toState) || !canTransition(scope.state, toState)) {
      throw capacityError(CAPACITY_ERROR.ACTIVATION_TRANSITION_INVALID, `Cannot move scope from ${scope.state} to ${toState}`);
    }
    if (toState === ACTIVATION_STATE.LEGACY && scope.firstV2SaleAt) {
      throw capacityError(
        CAPACITY_ERROR.ACTIVATION_TRANSITION_INVALID,
        'V2 has sold capacity in this scope; returning to legacy requires the post-sale rollback runbook',
      );
    }

    let gateResults: GateResult[] | undefined;
    let approval: { approvedBy: string; approvedAt: string } | undefined;
    if (toState === ACTIVATION_STATE.READY_FOR_ACTIVATION || toState === ACTIVATION_STATE.AUTHORITATIVE) {
      const approvedBy = optionalText(input.approvedBy, 'approvedBy');
      if (toState === ACTIVATION_STATE.AUTHORITATIVE && approvedBy && approvedBy === actor) {
        throw capacityError(CAPACITY_ERROR.ACTIVATION_TRANSITION_INVALID, 'Activation approval must come from a second operator');
      }
      approval = approvedBy ? { approvedBy, approvedAt: this.nowIso() } : undefined;
      gateResults = evaluateGates(await this.collectEvidence(scope, approval), { requireApproval: toState === ACTIVATION_STATE.AUTHORITATIVE });
      if (gateResults.some((gate) => !gate.passed)) {
        recordCapacityMetric(CAPACITY_METRIC.ACTIVATION_GATES_FAILED);
        await this.saveGateResults(scope, gateResults);
        throw capacityError(CAPACITY_ERROR.ACTIVATION_GATES_FAILED, 'Activation gates did not pass', {
          failed: gateResults.filter((gate) => !gate.passed),
        });
      }
    }

    const now = this.nowIso();
    const next: CapacityActivationScope = {
      ...scope,
      state: toState,
      salesEngine: NEW_SALES_ENGINE[toState],
      activationVersion: scope.activationVersion + 1,
      ...(gateResults ? { lastGateResults: gateResults, lastVerifiedAt: now } : {}),
      ...(approval && toState === ACTIVATION_STATE.AUTHORITATIVE ? { approvedBy: approval.approvedBy, approvedAt: approval.approvedAt } : {}),
      ...(reason ? { reason } : {}),
      updatedBy: actor,
      version: scope.version + 1,
      updatedAt: now,
    };
    const history = await this.repository.listHistory(scope.scopeId, 1);
    try {
      await this.repository.transact([
        this.repository.scopePutAction(next, scope.version),
        ...this.fenceActions(next, now),
        this.repository.historyPutAction({
          scopeId: scope.scopeId,
          sequence: (history[0]?.sequence ?? 0) + 1,
          fromState: scope.state,
          toState,
          activationVersion: next.activationVersion,
          actor,
          ...(reason ? { reason } : {}),
          ...(gateResults ? { gateResults } : {}),
          at: now,
        }),
      ]);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        // A V2 sale, assessment or another operator changed the scope after it was read.
        throw capacityError(CAPACITY_ERROR.ACTIVATION_TRANSITION_INVALID, 'Scope changed concurrently; re-read it and retry the transition');
      }
      throw error;
    }
    recordCapacityMetric(CAPACITY_METRIC.ACTIVATION_TRANSITIONED);
    if (toState === ACTIVATION_STATE.SALES_PAUSED) recordCapacityMetric(CAPACITY_METRIC.ACTIVATION_SALES_PAUSED);
    logger.info({
      event: 'capacity_activation_transition',
      scopeId: scope.scopeId,
      fromState: scope.state,
      toState,
      activationVersion: next.activationVersion,
    });
    return { ...toView(next), ...(gateResults ? { gateResults } : {}) };
  }

  /** Read-only readiness check; never changes state. */
  async verify(input: { scopeId?: unknown }): Promise<{ scopeId: string; ready: boolean; gateResults: GateResult[] }> {
    const scope = await this.require(requiredText(input.scopeId, 'scopeId'));
    const gateResults = evaluateGates(await this.collectEvidence(scope, undefined), { requireApproval: false });
    return { scopeId: scope.scopeId, ready: gateResults.every((gate) => gate.passed), gateResults };
  }

  /**
   * Computes and records the fresh-init proof server-side. Counts come from
   * Booking and the Availability table, never from the caller. Sales must be
   * closed first so nothing can be sold between the assessment and activation;
   * the gates re-run the same checks live before every gated transition.
   */
  async recordFreshInitAssessment(input: {
    scopeId?: unknown;
    actor?: unknown;
    legacyObligationCount?: unknown;
    sourceSnapshotId?: unknown;
  }): Promise<ScopeView & { assessment: FreshInitAssessment }> {
    const scope = await this.require(requiredText(input.scopeId, 'scopeId'));
    const actor = requiredText(input.actor, 'actor');
    if (scope.strategy !== ACTIVATION_STRATEGY.FRESH_INIT) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Only fresh-init scopes record a fresh-init assessment');
    }
    if (input.legacyObligationCount !== undefined || input.sourceSnapshotId !== undefined) {
      throw capacityError(
        CAPACITY_ERROR.VALIDATION_ERROR,
        'legacyObligationCount and sourceSnapshotId are computed server-side; send only scopeId and actor',
      );
    }
    if (scope.state !== ACTIVATION_STATE.MIGRATION_PENDING && scope.state !== ACTIVATION_STATE.RECONCILIATION_REQUIRED) {
      throw capacityError(
        CAPACITY_ERROR.ACTIVATION_TRANSITION_INVALID,
        `Close sales first: move the scope to ${ACTIVATION_STATE.MIGRATION_PENDING} before assessing (state is ${scope.state})`,
      );
    }
    const pools = await this.loadPools(scope.capacityPoolIds);
    const facts = await this.scopeFacts(scope, pools);
    const assessment = await this.freshInit.assess(scope, facts, { assessmentId: this.newId(), actor });
    const now = this.nowIso();
    const next: CapacityActivationScope = {
      ...scope,
      freshInitAssessment: assessment,
      updatedBy: actor,
      version: scope.version + 1,
      updatedAt: now,
    };
    await this.repository.transact([this.repository.scopePutAction(next, scope.version)]);
    recordCapacityMetric(assessment.verified ? CAPACITY_METRIC.FRESH_INIT_VERIFIED : CAPACITY_METRIC.FRESH_INIT_REJECTED);
    return { ...toView(next), assessment };
  }

  private fenceActions(scope: CapacityActivationScope, now: string): TransactAction[] {
    return scope.capacityPoolIds.map((capacityPoolId) =>
      this.repository.poolFencePutAction({
        capacityPoolId,
        scopeId: scope.scopeId,
        state: scope.state,
        salesOpen: v2SalesOpen(scope.state),
        activationVersion: scope.activationVersion,
        updatedAt: now,
      }),
    );
  }

  private async saveGateResults(scope: CapacityActivationScope, gateResults: GateResult[]): Promise<void> {
    try {
      await this.repository.transact([
        this.repository.scopePutAction(
          { ...scope, lastGateResults: gateResults, lastVerifiedAt: this.nowIso(), version: scope.version + 1, updatedAt: this.nowIso() },
          scope.version,
        ),
      ]);
    } catch (error) {
      logger.warn({ event: 'capacity_activation_gate_record_failed', scopeId: scope.scopeId, error: (error as Error).message });
    }
  }

  private async loadPools(capacityPoolIds: readonly string[]): Promise<CapacityPool[]> {
    const pools: CapacityPool[] = [];
    for (const capacityPoolId of capacityPoolIds) {
      const pool = await this.repository.getPool(capacityPoolId);
      if (!pool) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Pool ${capacityPoolId} not found`);
      pools.push(pool);
    }
    return pools;
  }

  private async vendorPools(vendorIds: readonly string[]): Promise<CapacityPool[]> {
    const pools: CapacityPool[] = [];
    for (const vendorId of vendorIds) {
      let cursor: string | undefined;
      do {
        const page = await this.repository.listPoolIdsForVendor(vendorId, 100, cursor);
        for (const capacityPoolId of page.items) {
          const pool = await this.repository.getPool(capacityPoolId);
          if (pool) pools.push(pool);
        }
        cursor = page.nextCursor;
      } while (cursor);
    }
    return pools;
  }

  private async collectEvidence(
    scope: CapacityActivationScope,
    approval: { approvedBy: string; approvedAt: string } | undefined,
  ): Promise<ActivationEvidence> {
    const today = this.nowIso().slice(0, 10);
    const pools = await this.loadPools(scope.capacityPoolIds);
    const facts = await this.scopeFacts(scope, pools);
    const requiredThrough = addDays(addCalendarMonths(today, this.config.horizonMonths), -1);

    const isFreshInit = scope.strategy === ACTIVATION_STRATEGY.FRESH_INIT;
    const live = isFreshInit
      ? (await this.freshInit.assess(scope, facts, { assessmentId: `live-${this.newId()}`, actor: 'activationGates' })).checks
      : [];
    const run = !isFreshInit && scope.migrationId ? await this.repository.getMigrationRun(scope.migrationId) : null;
    const evidence: ActivationEvidence = {
      stageAllowed: this.config.activationAllowedStages.includes(this.config.deploymentStage),
      poolsOutsideClosure: facts.poolsOutsideClosure,
      strategy: scope.strategy,
      ...(run
        ? {
            migration: {
              migrationId: run.migrationId,
              status: run.status === MIGRATION_RUN_STATUS.VERIFIED ? 'verified' : run.status,
              blockingFindings: run.blockingFindings,
              unknownPayments: run.unknownPayments,
            },
          }
        : {}),
      ...(isFreshInit
        ? {
            freshInit: {
              ...(scope.freshInitAssessment
                ? {
                    recorded: {
                      assessmentId: scope.freshInitAssessment.assessmentId,
                      verified: scope.freshInitAssessment.verified === true,
                      legacyObligationCount: scope.freshInitAssessment.legacyObligationCount,
                    },
                  }
                : {}),
              live,
            },
          }
        : {}),
      openConflicts: facts.openConflicts,
      driftBuckets: facts.driftBuckets,
      poolsNotCurrent: pools
        .filter(
          (pool) =>
            pool.inventoryMode !== INVENTORY_MODE.SHADOW ||
            pool.activeInventoryRevision === 0 ||
            pool.activeInventoryRevision !== pool.desiredInventoryRevision,
        )
        .map((pool) => pool.capacityPoolId),
      poolsShortOfHorizon: pools.filter((pool) => !pool.coverageThrough || pool.coverageThrough < requiredThrough).map((pool) => pool.capacityPoolId),
      poolsWithOtherTimezone: pools.filter((pool) => pool.timezone !== scope.timezone).map((pool) => pool.capacityPoolId),
      ...(approval ? { approval } : {}),
    };
    recordCapacityMetric(CAPACITY_METRIC.AVAILABILITY_RECONCILE_CHECKED);
    return evidence;
  }

  /** One read-only pass over the scope: crew closure, foreign fences, conflicts and the horizon audit. */
  private async scopeFacts(scope: CapacityActivationScope, pools: readonly CapacityPool[]): Promise<ScopeCapacityFacts & { openConflicts: number; driftBuckets: number }> {
    const today = this.nowIso().slice(0, 10);
    const closure = crewDependencyClosure(scope.capacityPoolIds, await this.vendorPools(scope.vendorIds));
    const poolsOutsideClosure = [...closure].filter((poolId) => !scope.capacityPoolIds.includes(poolId)).sort();
    const foreignFencedPools: string[] = [];
    for (const pool of pools) {
      const fence = await this.repository.getPoolFence(pool.capacityPoolId);
      if (fence && fence.scopeId !== scope.scopeId) foreignFencedPools.push(pool.capacityPoolId);
    }

    const requiredThrough = addDays(addCalendarMonths(today, this.config.horizonMonths), -1);
    let openConflicts = 0;
    let driftBuckets = 0;
    let consumedMinutes = 0;
    let ownedMinutes = 0;
    const consumedBucketKeys: string[] = [];
    for (const pool of pools) {
      let cursor: string | undefined;
      do {
        const page = await this.repository.listPoolConflicts(pool.capacityPoolId, 200, cursor);
        openConflicts += page.items.filter((conflict) => conflict.status !== CONFLICT_STATUS.RESOLVED).length;
        cursor = page.nextCursor;
      } while (cursor);
      for (let from = today; from <= requiredThrough; from = addDays(from, this.config.maxQueryDays)) {
        const to = minDate(addDays(from, this.config.maxQueryDays - 1), requiredThrough);
        const result = await this.audit.auditPool({ capacityPoolId: pool.capacityPoolId, fromDate: from, toDate: to }, { recordConflicts: false });
        driftBuckets += result.drift.length;
        consumedMinutes += result.consumedMinutes;
        ownedMinutes += result.ownedMinutes;
        consumedBucketKeys.push(...result.consumedBucketKeys);
      }
    }
    return { poolsOutsideClosure, foreignFencedPools, openConflicts, driftBuckets, consumedMinutes, ownedMinutes, consumedBucketKeys: consumedBucketKeys.slice(0, 10) };
  }
}
