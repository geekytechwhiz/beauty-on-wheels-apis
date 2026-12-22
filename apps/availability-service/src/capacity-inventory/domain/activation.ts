/**
 * Phase 6 activation registry. A scope is a community/resource dependency
 * group: every pool whose crews are shared with another pool in the scope must
 * be inside it, so legacy and V2 never sell the same physical crew minutes.
 */

import { failedFreshInitChecks, type FreshInitAssessment, type FreshInitCheckResult } from './fresh-init';

export const ACTIVATION_STATE = {
  LEGACY: 'legacy',
  SHADOW: 'shadow',
  MIGRATION_PENDING: 'migrationPending',
  RECONCILIATION_REQUIRED: 'reconciliationRequired',
  READY_FOR_ACTIVATION: 'readyForActivation',
  AUTHORITATIVE: 'authoritative',
  SALES_PAUSED: 'salesPaused',
} as const;
export type ActivationState = (typeof ACTIVATION_STATE)[keyof typeof ACTIVATION_STATE];

export const CAPACITY_ENGINE = {
  LEGACY: 'legacy',
  V2: 'v2',
} as const;
export type CapacityEngine = (typeof CAPACITY_ENGINE)[keyof typeof CAPACITY_ENGINE];

export const ACTIVATION_STRATEGY = {
  /** No legacy obligations exist in the scope; V2 starts empty. */
  FRESH_INIT: 'freshInit',
  /** Legacy obligations are migrated into V2 before activation. */
  LEGACY_MIGRATION: 'legacyMigration',
} as const;
export type ActivationStrategy = (typeof ACTIVATION_STRATEGY)[keyof typeof ACTIVATION_STRATEGY];

/** Who may sell new capacity in each state. `closed` means nobody: checkout fails safely. */
export const NEW_SALES_ENGINE: Record<ActivationState, CapacityEngine | 'closed'> = {
  legacy: CAPACITY_ENGINE.LEGACY,
  shadow: CAPACITY_ENGINE.LEGACY,
  migrationPending: 'closed',
  reconciliationRequired: 'closed',
  readyForActivation: 'closed',
  authoritative: CAPACITY_ENGINE.V2,
  salesPaused: 'closed',
};

/** V2 holds are accepted only while V2 owns sales for the scope. */
export function v2SalesOpen(state: ActivationState): boolean {
  return NEW_SALES_ENGINE[state] === CAPACITY_ENGINE.V2;
}

/**
 * Legacy slot and community-visit reservations may debit a vendor's crews only
 * while legacy owns sales for its scope; otherwise legacy and V2 would sell the
 * same physical minutes.
 */
export function legacySalesOpen(state: ActivationState): boolean {
  return NEW_SALES_ENGINE[state] === CAPACITY_ENGINE.LEGACY;
}

const TRANSITIONS: Record<ActivationState, readonly ActivationState[]> = {
  legacy: [ACTIVATION_STATE.SHADOW, ACTIVATION_STATE.MIGRATION_PENDING],
  shadow: [ACTIVATION_STATE.LEGACY, ACTIVATION_STATE.MIGRATION_PENDING],
  migrationPending: [ACTIVATION_STATE.RECONCILIATION_REQUIRED, ACTIVATION_STATE.READY_FOR_ACTIVATION, ACTIVATION_STATE.LEGACY],
  reconciliationRequired: [ACTIVATION_STATE.MIGRATION_PENDING, ACTIVATION_STATE.READY_FOR_ACTIVATION, ACTIVATION_STATE.LEGACY],
  readyForActivation: [ACTIVATION_STATE.AUTHORITATIVE, ACTIVATION_STATE.RECONCILIATION_REQUIRED, ACTIVATION_STATE.LEGACY],
  authoritative: [ACTIVATION_STATE.SALES_PAUSED],
  // Leaving salesPaused for legacy is only permitted before any V2 sale (checked by the service).
  salesPaused: [ACTIVATION_STATE.AUTHORITATIVE, ACTIVATION_STATE.RECONCILIATION_REQUIRED, ACTIVATION_STATE.LEGACY],
};

export function canTransition(from: ActivationState, to: ActivationState): boolean {
  return TRANSITIONS[from].includes(to);
}

export const ACTIVATION_GATE = {
  STAGE_ALLOWED: 'stageAllowed',
  SHARED_CREW_CLOSURE: 'sharedCrewClosure',
  MIGRATION_VERIFIED: 'migrationVerified',
  /** Fresh-init scopes only: recorded and live server-side proof of zero legacy obligations. */
  FRESH_INIT_VERIFIED: 'freshInitVerified',
  NO_BLOCKING_FINDINGS: 'noBlockingFindings',
  NO_UNKNOWN_PAYMENTS: 'noUnknownPayments',
  NO_OPEN_CONFLICTS: 'noOpenConflicts',
  BALANCES_RECONCILED: 'balancesReconciled',
  INVENTORY_CURRENT: 'inventoryCurrent',
  HORIZON_COVERED: 'horizonCovered',
  TIMEZONE_CONSISTENT: 'timezoneConsistent',
  APPROVAL_RECORDED: 'approvalRecorded',
} as const;
export type ActivationGate = (typeof ACTIVATION_GATE)[keyof typeof ACTIVATION_GATE];

export interface GateResult {
  gate: ActivationGate;
  passed: boolean;
  detail?: string;
}

export interface ActivationEvidence {
  stageAllowed: boolean;
  /** Pools outside the scope that share a crew with it. */
  poolsOutsideClosure: readonly string[];
  strategy: ActivationStrategy;
  migration?: {
    migrationId: string;
    status: string;
    blockingFindings: number;
    unknownPayments: number;
  };
  /** Fresh-init proof: the recorded assessment and a live re-check taken while the gates run. */
  freshInit?: {
    recorded?: Pick<FreshInitAssessment, 'verified' | 'legacyObligationCount' | 'assessmentId'>;
    live: readonly FreshInitCheckResult[];
  };
  openConflicts: number;
  driftBuckets: number;
  poolsNotCurrent: readonly string[];
  poolsShortOfHorizon: readonly string[];
  poolsWithOtherTimezone: readonly string[];
  approval?: { approvedBy: string; approvedAt: string };
}

/** Every gate must pass before `readyForActivation` → `authoritative`. */
export function evaluateGates(evidence: ActivationEvidence, options: { requireApproval: boolean }): GateResult[] {
  const results: GateResult[] = [];
  const add = (gate: ActivationGate, passed: boolean, detail?: string) => results.push({ gate, passed, ...(detail && !passed ? { detail } : {}) });
  add(ACTIVATION_GATE.STAGE_ALLOWED, evidence.stageAllowed, 'stage is not in CAPACITY_ACTIVATION_ALLOWED_STAGES');
  add(
    ACTIVATION_GATE.SHARED_CREW_CLOSURE,
    evidence.poolsOutsideClosure.length === 0,
    `pools sharing crews outside the scope: ${evidence.poolsOutsideClosure.join(', ')}`,
  );
  if (evidence.strategy === ACTIVATION_STRATEGY.LEGACY_MIGRATION) {
    add(ACTIVATION_GATE.MIGRATION_VERIFIED, evidence.migration?.status === 'verified', `migration status ${evidence.migration?.status ?? 'missing'}`);
    add(ACTIVATION_GATE.NO_BLOCKING_FINDINGS, (evidence.migration?.blockingFindings ?? 1) === 0, `${evidence.migration?.blockingFindings ?? 'unknown'} blocking findings`);
    add(ACTIVATION_GATE.NO_UNKNOWN_PAYMENTS, (evidence.migration?.unknownPayments ?? 1) === 0, `${evidence.migration?.unknownPayments ?? 'unknown'} unresolved payments`);
  } else {
    const recorded = evidence.freshInit?.recorded;
    const live = evidence.freshInit?.live ?? [];
    const liveClean = live.length > 0 && live.every((check) => check.passed);
    add(
      ACTIVATION_GATE.FRESH_INIT_VERIFIED,
      recorded?.verified === true && liveClean,
      !recorded
        ? 'no fresh-init assessment recorded (recordCapacityFreshInitAssessment)'
        : !recorded.verified
          ? `recorded assessment ${recorded.assessmentId} found ${recorded.legacyObligationCount} legacy obligations`
          : `live re-check failed: ${failedFreshInitChecks(live) || 'not evaluated'}`,
    );
  }
  add(ACTIVATION_GATE.NO_OPEN_CONFLICTS, evidence.openConflicts === 0, `${evidence.openConflicts} open conflicts`);
  add(ACTIVATION_GATE.BALANCES_RECONCILED, evidence.driftBuckets === 0, `${evidence.driftBuckets} buckets drift from ownership`);
  add(ACTIVATION_GATE.INVENTORY_CURRENT, evidence.poolsNotCurrent.length === 0, `inventory not current: ${evidence.poolsNotCurrent.join(', ')}`);
  add(ACTIVATION_GATE.HORIZON_COVERED, evidence.poolsShortOfHorizon.length === 0, `horizon short: ${evidence.poolsShortOfHorizon.join(', ')}`);
  add(ACTIVATION_GATE.TIMEZONE_CONSISTENT, evidence.poolsWithOtherTimezone.length === 0, `timezone differs: ${evidence.poolsWithOtherTimezone.join(', ')}`);
  if (options.requireApproval) add(ACTIVATION_GATE.APPROVAL_RECORDED, !!evidence.approval?.approvedBy, 'activation approval missing');
  return results;
}

/** Transitive closure of pools that share any crew, starting from the scope's pools. */
export function crewDependencyClosure(
  seedPoolIds: readonly string[],
  pools: ReadonlyArray<{ capacityPoolId: string; crewIds: readonly string[] }>,
): Set<string> {
  const closure = new Set(seedPoolIds);
  const crews = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const pool of pools) if (closure.has(pool.capacityPoolId)) pool.crewIds.forEach((crew) => crews.add(crew));
    for (const pool of pools) {
      if (!closure.has(pool.capacityPoolId) && pool.crewIds.some((crew) => crews.has(crew))) {
        closure.add(pool.capacityPoolId);
        grew = true;
      }
    }
  }
  return closure;
}

export interface CapacityActivationScope {
  scopeId: string;
  state: ActivationState;
  strategy: ActivationStrategy;
  /** Engine that owns new sales; `closed` while migrating, reconciling or paused. */
  salesEngine: CapacityEngine | 'closed';
  /** Increments on every state change; V2 holds and Booking pin it. */
  activationVersion: number;
  communityIds: string[];
  vendorIds: string[];
  capacityPoolIds: string[];
  timezone: string;
  migrationId?: string;
  /** Fresh-init evidence: server-side assessment of legacy obligations at a Booking snapshot. */
  freshInitAssessment?: FreshInitAssessment;
  lastGateResults?: GateResult[];
  lastVerifiedAt?: string;
  approvedBy?: string;
  approvedAt?: string;
  /** Set on the first V2 hold accepted while authoritative; rollback to legacy is then forbidden. */
  firstV2SaleAt?: string;
  reason?: string;
  updatedBy: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** Per-pool fence row checked inside every V2 hold transaction. */
export interface PoolActivationFence {
  capacityPoolId: string;
  scopeId: string;
  state: ActivationState;
  salesOpen: boolean;
  activationVersion: number;
  updatedAt: string;
}

export interface ActivationHistoryEntry {
  scopeId: string;
  sequence: number;
  fromState: ActivationState | null;
  toState: ActivationState;
  activationVersion: number;
  actor: string;
  reason?: string;
  gateResults?: GateResult[];
  at: string;
}

/** Engine routing result for every capacity operation. */
export interface EngineRoute {
  engine: CapacityEngine | 'closed';
  scopeId?: string;
  state?: ActivationState;
  activationVersion?: number;
}

/** Operations on existing records follow their pinned engine; only new sales follow the scope. */
export function routeOperation(
  scope: Pick<CapacityActivationScope, 'scopeId' | 'state' | 'activationVersion'> | null,
  pinnedEngine?: CapacityEngine,
): EngineRoute {
  if (pinnedEngine) return { engine: pinnedEngine, ...(scope ? { scopeId: scope.scopeId, state: scope.state, activationVersion: scope.activationVersion } : {}) };
  if (!scope) return { engine: CAPACITY_ENGINE.LEGACY };
  return { engine: NEW_SALES_ENGINE[scope.state], scopeId: scope.scopeId, state: scope.state, activationVersion: scope.activationVersion };
}
