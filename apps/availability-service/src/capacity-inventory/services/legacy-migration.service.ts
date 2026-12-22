import { randomUUID } from 'node:crypto';

import { createLogger } from '@api-hub/observability';
import { ConditionalWriteConflictError } from '@api-hub/utils';

import { capacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import { ACTIVATION_STATE, type CapacityActivationScope } from '../domain/activation';
import { addDays, minDate } from '../domain/calendar';
import { rebalanceDemand, type CapacityBucket } from '../domain/capacity-bucket';
import { CONFLICT_KIND } from '../domain/constants';
import { monthOf } from '../domain/keys';
import {
  BLOCKING_FINDINGS,
  LEGACY_OBLIGATION_KIND,
  LEGACY_PAYMENT_STATUS,
  MIGRATION_FINDING,
  MIGRATION_POLICY_VERSION,
  OBLIGATION_DISPOSITION,
  chooseBucket,
  classifyObligations,
  migratedReservationId,
  migrationIdFor,
  type ClassifiedObligation,
  type LegacyObligation,
  type MigrationFinding,
} from '../domain/legacy-migration';
import type { CapacityPool } from '../domain/records';
import { ALLOCATION_STATUS } from '../domain/reservation-constants';
import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import type { ReservationAllocation } from '../domain/reservation-records';
import {
  MIGRATION_OBLIGATION_STATUS,
  MIGRATION_RUN_STATUS,
  getCapacityActivationRepository,
  type CapacityActivationRepository,
  type MigrationObligationRecord,
  type MigrationRun,
} from '../repositories/capacity-activation.repository';
import { failedIndexes, isTransactionContention } from '../repositories/capacity-reservation.repository';
import { optionalText, requiredText } from './allocation-planning.service';
import { CapacityConflictRecorder } from './capacity-conflicts';
import { CAPACITY_METRIC, recordCapacityMetric } from './capacity-metrics';
import { systemClock, type Clock } from './capacity-generation.service';
import { ReservationAuditService } from './reservation-audit.service';

const logger = createLogger({ service: 'availability-legacy-migration', redactPII: true });

const MAX_OBLIGATIONS = 20_000;
const OBLIGATION_WRITE_BATCH = 25;
const LEASE_SECONDS = 120;
const MAX_BUCKET_RETRIES = 5;

export interface CommunityMigrationReport {
  communityId: string;
  capacityPoolIds: string[];
  paidPlans: number;
  futurePaidVisits: number;
  oneTimeAppointments: number;
  renewalObligations: number;
  activeHolds: number;
  unscheduledEntitlements: number;
  missingDurations: number;
  duplicateLegacyDebits: number;
  unknownPayments: number;
  pendingPayments: number;
  obligationsToMigrate: number;
  crewMinutesToMigrate: number;
  capacityDeficitMinutes: number;
  noSupplyObligations: number;
  blockingFindings: number;
  eligibleForActivation: boolean;
}

export interface MigrationAssessment {
  dryRun: true;
  migrationId: string;
  scopeId: string;
  sourceSnapshotId: string;
  policyVersion: number;
  communities: CommunityMigrationReport[];
  findings: MigrationFinding[];
  totals: { obligations: number; migrate: number; preserve: number; exception: number; crewMinutes: number; blockingFindings: number };
}
 
export class LegacyMigrationService {
  private readonly conflicts: CapacityConflictRecorder;
  private readonly audit: ReservationAuditService;

  constructor(
    private readonly repository: CapacityActivationRepository = getCapacityActivationRepository(),
    private readonly config: CapacityInventoryConfig = capacityInventoryConfig(),
    private readonly clock: Clock = systemClock,
    private readonly newId: () => string = randomUUID,
  ) {
    this.conflicts = new CapacityConflictRecorder(repository);
    this.audit = new ReservationAuditService(repository, config, clock);
  }

  private nowIso(): string {
    return this.clock.now().toISOString();
  }

  private after(seconds: number): string {
    return new Date(this.clock.now().getTime() + seconds * 1000).toISOString();
  }

  // ---------------------------------------------------------------------------
  // Assessment (read-only)
  // ---------------------------------------------------------------------------

  async assess(input: { scopeId?: unknown; sourceSnapshotId?: unknown; obligations?: unknown }): Promise<MigrationAssessment> {
    const scope = await this.requireScope(requiredText(input.scopeId, 'scopeId'));
    const sourceSnapshotId = requiredText(input.sourceSnapshotId, 'sourceSnapshotId');
    const obligations = this.obligationsOf(input.obligations);
    const pools = await this.scopePools(scope);
    const classified = classifyObligations(obligations, { communityIds: scope.communityIds, vendorIds: scope.vendorIds, timezone: scope.timezone });
    const simulated = await this.simulate(classified, pools);
    return this.report(scope, sourceSnapshotId, simulated, pools);
  }

  // ---------------------------------------------------------------------------
  // Apply
  // ---------------------------------------------------------------------------

  /** Creates (or resumes) the durable run. Returns the assessment when `dryRun` is not explicitly false. */
  async start(input: {
    scopeId?: unknown;
    sourceSnapshotId?: unknown;
    sourceWatermark?: unknown;
    obligations?: unknown;
    dryRun?: unknown;
    confirmScopeId?: unknown;
    actor?: unknown;
    approvedBy?: unknown;
  }): Promise<MigrationAssessment | MigrationRun> {
    const assessment = await this.assess(input);
    if (input.dryRun !== false) return assessment;

    const scope = await this.requireScope(assessment.scopeId);
    const actor = requiredText(input.actor, 'actor');
    const approvedBy = optionalText(input.approvedBy, 'approvedBy');
    if (!this.config.migrationApplyStages.includes(this.config.deploymentStage)) {
      throw capacityError(CAPACITY_ERROR.MIGRATION_NOT_AUTHORIZED, `Migration apply is not permitted on stage "${this.config.deploymentStage}"`);
    }
    if (optionalText(input.confirmScopeId, 'confirmScopeId') !== scope.scopeId) {
      throw capacityError(CAPACITY_ERROR.MIGRATION_NOT_AUTHORIZED, 'confirmScopeId must repeat the scope being migrated');
    }
    if (!approvedBy || approvedBy === actor) {
      throw capacityError(CAPACITY_ERROR.MIGRATION_NOT_AUTHORIZED, 'Migration apply needs approval from a second operator');
    }
    if (scope.state !== ACTIVATION_STATE.MIGRATION_PENDING) {
      throw capacityError(CAPACITY_ERROR.MIGRATION_NOT_AUTHORIZED, 'Scope must be in migrationPending (sales closed) before migration applies');
    }

    const existing = await this.repository.getMigrationRun(assessment.migrationId);
    if (existing) {
      if (existing.expectedObligations !== assessment.totals.obligations) {
        throw capacityError(CAPACITY_ERROR.IDEMPOTENCY_CONFLICT, 'Migration run exists with a different obligation set');
      }
      return existing;
    }

    const obligations = this.obligationsOf(input.obligations);
    const classified = classifyObligations(obligations, { communityIds: scope.communityIds, vendorIds: scope.vendorIds, timezone: scope.timezone });
    const now = this.nowIso();
    const run: MigrationRun = {
      migrationId: assessment.migrationId,
      scopeId: scope.scopeId,
      communityIds: scope.communityIds,
      sourceSnapshotId: assessment.sourceSnapshotId,
      sourceWatermark: requiredText(input.sourceWatermark, 'sourceWatermark'),
      policyVersion: MIGRATION_POLICY_VERSION,
      status: MIGRATION_RUN_STATUS.ASSESSED,
      expectedObligations: assessment.totals.obligations,
      migrateObligations: assessment.totals.migrate,
      preservedObligations: assessment.totals.preserve,
      exceptionObligations: assessment.totals.exception,
      blockingFindings: classified.reduce((sum, item) => sum + item.findings.filter((finding) => BLOCKING_FINDINGS.has(finding.code)).length, 0),
      unknownPayments: classified.filter((item) =>
        item.findings.some((finding) => finding.code === MIGRATION_FINDING.UNKNOWN_PAYMENT || finding.code === MIGRATION_FINDING.PENDING_PAYMENT),
      ).length,
      expectedCrewMinutes: assessment.totals.crewMinutes,
      migratedObligations: 0,
      migratedCrewMinutes: 0,
      deficitMinutes: 0,
      checkpoint: 0,
      fencingToken: 0,
      retryCount: 0,
      requestedBy: actor,
      approvedBy,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    await this.repository.transact([this.repository.migrationRunPutAction(run, null)]);
    const records: MigrationObligationRecord[] = classified.map((item, ordinal) => ({
      migrationId: run.migrationId,
      ordinal,
      obligationId: item.obligation.obligationId,
      obligation: item.obligation,
      disposition: item.disposition,
      status:
        item.disposition === OBLIGATION_DISPOSITION.MIGRATE
          ? MIGRATION_OBLIGATION_STATUS.PENDING
          : item.disposition === OBLIGATION_DISPOSITION.PRESERVE
            ? MIGRATION_OBLIGATION_STATUS.PRESERVED
            : MIGRATION_OBLIGATION_STATUS.EXCEPTION,
      findings: item.findings,
      version: 1,
    }));
    // Duplicate legacy ids collapse onto one record; the first occurrence wins.
    const seen = new Set<string>();
    const firstWins = records.filter((record) => !seen.has(record.obligationId) && !!seen.add(record.obligationId));
    for (let index = 0; index < firstWins.length; index += OBLIGATION_WRITE_BATCH) {
      const batch = firstWins.slice(index, index + OBLIGATION_WRITE_BATCH);
      try {
        await this.repository.transact(batch.map((record) => this.repository.obligationPutAction(record, null)));
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    logger.info({ event: 'legacy_migration_started', migrationId: run.migrationId, scopeId: run.scopeId, obligations: run.expectedObligations });
    return run;
  }

  /**
   * Applies pending obligations until done or out of budget. Safe to call
   * concurrently and after crashes: the lease admits one worker, the fencing
   * token rejects a worker whose lease was taken over, and every obligation
   * writes a deterministic ownership row exactly once.
   */
  async run(input: { migrationId?: unknown; budgetMs?: number }): Promise<MigrationRun> {
    const migrationId = requiredText(input.migrationId, 'migrationId');
    const deadline = this.clock.now().getTime() + (input.budgetMs ?? 40_000);
    let run = await this.claim(migrationId);
    if (!run) return this.requireRun(migrationId);

    const records = (await this.repository.listObligations(migrationId, MAX_OBLIGATIONS)).sort((left, right) => left.ordinal - right.ordinal);
    const pools = await this.scopePools(await this.requireScope(run.scopeId));
    for (const record of records) {
      if (record.status !== MIGRATION_OBLIGATION_STATUS.PENDING) continue;
      if (this.clock.now().getTime() > deadline) return this.release(run, 'budget exhausted');
      const outcome = await this.applyObligation(run, record, pools);
      if (outcome === 'leaseLost') return this.requireRun(migrationId);
    }
    run = await this.requireRun(migrationId);
    return this.reconcile(run);
  }

  async getRun(migrationId: unknown): Promise<MigrationRun & { obligations?: MigrationObligationRecord[] }> {
    return this.requireRun(requiredText(migrationId, 'migrationId'));
  }

  // ---------------------------------------------------------------------------
  // Reconciliation
  // ---------------------------------------------------------------------------

  /** Proves every migrated obligation is owned exactly once and buckets equal their ownership. */
  async reconcile(run: MigrationRun): Promise<MigrationRun> {
    const records = await this.repository.listObligations(run.migrationId, MAX_OBLIGATIONS);
    let missingOwnership = 0;
    const ranges = new Map<string, { from: string; to: string }>();
    for (const record of records) {
      if (record.status !== MIGRATION_OBLIGATION_STATUS.MIGRATED) continue;
      const allocation = await this.repository.getAllocation(record.reservationId!, 0, 0);
      const expected = this.allocationStatusFor(record.obligation);
      if (
        !allocation ||
        allocation.status !== expected ||
        allocation.crewMinutes !== record.crewMinutes ||
        allocation.crewId !== record.crewId ||
        allocation.blockId !== record.blockId
      ) {
        missingOwnership += 1;
      }
      const range = ranges.get(record.capacityPoolId!) ?? { from: record.date!, to: record.date! };
      ranges.set(record.capacityPoolId!, { from: record.date! < range.from ? record.date! : range.from, to: record.date! > range.to ? record.date! : range.to });
    }
    let driftBuckets = 0;
    for (const [capacityPoolId, range] of ranges) {
      for (let from = range.from; from <= range.to; from = addDays(from, this.config.maxQueryDays)) {
        const to = minDate(addDays(from, this.config.maxQueryDays - 1), range.to);
        driftBuckets += (await this.audit.auditPool({ capacityPoolId, fromDate: from, toDate: to }, { recordConflicts: false })).drift.length;
      }
    }
    const pending = records.filter((record) => record.status === MIGRATION_OBLIGATION_STATUS.PENDING).length;
    const blockingFindings = records.reduce((sum, record) => sum + record.findings.filter((finding) => BLOCKING_FINDINGS.has(finding.code)).length, 0);
    const status =
      pending > 0
        ? MIGRATION_RUN_STATUS.MIGRATING
        : missingOwnership === 0 && driftBuckets === 0
          ? MIGRATION_RUN_STATUS.VERIFIED
          : MIGRATION_RUN_STATUS.RECONCILIATION_REQUIRED;
    const now = this.nowIso();
    const next: MigrationRun = {
      ...run,
      status,
      blockingFindings,
      driftBuckets: driftBuckets + missingOwnership,
      ...(status === MIGRATION_RUN_STATUS.VERIFIED ? { verifiedAt: now } : {}),
      leaseToken: undefined,
      leaseExpiresAt: undefined,
      version: run.version + 1,
      updatedAt: now,
    };
    await this.repository.transact([this.repository.migrationRunPutAction(next, run.version)]);
    if (status === MIGRATION_RUN_STATUS.RECONCILIATION_REQUIRED) recordCapacityMetric(CAPACITY_METRIC.LEGACY_MIGRATION_RECONCILIATION_REQUIRED);
    logger.info({ event: 'legacy_migration_reconciled', migrationId: run.migrationId, status, driftBuckets, missingOwnership, blockingFindings });
    return next;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private obligationsOf(value: unknown): LegacyObligation[] {
    if (!Array.isArray(value) || value.length > MAX_OBLIGATIONS) {
      throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `obligations must be an array of at most ${MAX_OBLIGATIONS}`);
    }
    for (const item of value) {
      const obligation = item as Partial<LegacyObligation>;
      if (!obligation || typeof obligation.obligationId !== 'string' || typeof obligation.communityId !== 'string' || typeof obligation.vendorId !== 'string') {
        throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'Each obligation needs obligationId, communityId and vendorId');
      }
      if (!(Object.values(LEGACY_OBLIGATION_KIND) as unknown[]).includes(obligation.kind)) {
        throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Obligation ${obligation.obligationId} has an unknown kind`);
      }
      if (!(Object.values(LEGACY_PAYMENT_STATUS) as unknown[]).includes(obligation.paymentStatus)) {
        throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Obligation ${obligation.obligationId} has an unknown paymentStatus`);
      }
    }
    return value as LegacyObligation[];
  }

  private async requireScope(scopeId: string): Promise<CapacityActivationScope> {
    const scope = await this.repository.getScope(scopeId);
    if (!scope) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Activation scope ${scopeId} not found`);
    return scope;
  }

  private async requireRun(migrationId: string): Promise<MigrationRun> {
    const run = await this.repository.getMigrationRun(migrationId);
    if (!run) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Migration run ${migrationId} not found`);
    return run;
  }

  private async scopePools(scope: CapacityActivationScope): Promise<CapacityPool[]> {
    const pools: CapacityPool[] = [];
    for (const capacityPoolId of scope.capacityPoolIds) {
      const pool = await this.repository.getPool(capacityPoolId);
      if (pool) pools.push(pool);
    }
    return pools;
  }

  private poolFor(obligation: LegacyObligation, pools: readonly CapacityPool[]): CapacityPool | undefined {
    return pools.find((pool) => pool.communityId === obligation.communityId && pool.vendorId === obligation.vendorId);
  }

  private allocationStatusFor(obligation: LegacyObligation): ReservationAllocation['status'] {
    return obligation.kind === LEGACY_OBLIGATION_KIND.RENEWAL_RESERVED ? ALLOCATION_STATUS.RENEWAL_RESERVED : ALLOCATION_STATUS.CONFIRMED;
  }

  private async bucketsFor(pool: CapacityPool, date: string): Promise<CapacityBucket[]> {
    return this.repository.listBuckets(pool.capacityPoolId, monthOf(date), date, date);
  }

  /** Deterministic in-memory consumption over current buckets: same order the apply uses. */
  private async simulate(
    classified: ClassifiedObligation[],
    pools: readonly CapacityPool[],
  ): Promise<Array<ClassifiedObligation & { deficitMinutes: number; capacityPoolId?: string }>> {
    const cache = new Map<string, CapacityBucket[]>();
    const result: Array<ClassifiedObligation & { deficitMinutes: number; capacityPoolId?: string }> = [];
    for (const item of classified) {
      if (item.disposition !== OBLIGATION_DISPOSITION.MIGRATE) {
        result.push({ ...item, deficitMinutes: 0 });
        continue;
      }
      const pool = this.poolFor(item.obligation, pools);
      if (!pool) {
        result.push(this.withFinding(item, MIGRATION_FINDING.NO_SUPPLY, 'no V2 pool for community and vendor'));
        continue;
      }
      const key = `${pool.capacityPoolId}#${item.obligation.serviceDate}`;
      if (!cache.has(key)) cache.set(key, (await this.bucketsFor(pool, item.obligation.serviceDate!)).map((bucket) => ({ ...bucket })));
      const buckets = cache.get(key)!;
      const choice = chooseBucket(item.obligation, buckets);
      if (!choice) {
        result.push({ ...this.withFinding(item, MIGRATION_FINDING.NO_SUPPLY, 'no V2 supply in the visit window'), capacityPoolId: pool.capacityPoolId });
        continue;
      }
      choice.bucket.soldMinutes += item.obligation.durationMinutes!;
      const flagged = choice.deficitMinutes > 0 ? this.withFinding(item, MIGRATION_FINDING.CAPACITY_DEFICIT, `${choice.deficitMinutes} minutes short`) : { ...item, deficitMinutes: 0 };
      result.push({ ...flagged, deficitMinutes: choice.deficitMinutes, capacityPoolId: pool.capacityPoolId });
    }
    return result;
  }

  private withFinding(item: ClassifiedObligation, code: MigrationFinding['code'], detail: string): ClassifiedObligation & { deficitMinutes: number } {
    return {
      ...item,
      findings: [...item.findings, { obligationId: item.obligation.obligationId, code, detail }],
      deficitMinutes: 0,
    };
  }

  private report(
    scope: CapacityActivationScope,
    sourceSnapshotId: string,
    simulated: Array<ClassifiedObligation & { deficitMinutes: number }>,
    pools: readonly CapacityPool[],
  ): MigrationAssessment {
    const communities = scope.communityIds.map((communityId): CommunityMigrationReport => {
      const items = simulated.filter((item) => item.obligation.communityId === communityId);
      const has = (item: ClassifiedObligation, code: MigrationFinding['code']) => item.findings.some((finding) => finding.code === code);
      const migrating = items.filter((item) => item.disposition === OBLIGATION_DISPOSITION.MIGRATE);
      const blockingFindings = items.reduce((sum, item) => sum + item.findings.filter((finding) => BLOCKING_FINDINGS.has(finding.code)).length, 0);
      const paid = (item: ClassifiedObligation) => item.obligation.paymentStatus === LEGACY_PAYMENT_STATUS.CAPTURED;
      return {
        communityId,
        capacityPoolIds: pools.filter((pool) => pool.communityId === communityId).map((pool) => pool.capacityPoolId),
        paidPlans: new Set(items.filter((item) => paid(item) && item.obligation.planId).map((item) => item.obligation.planId)).size,
        futurePaidVisits: items.filter((item) => paid(item) && item.obligation.kind === LEGACY_OBLIGATION_KIND.PAID_VISIT).length,
        oneTimeAppointments: items.filter((item) => item.obligation.kind === LEGACY_OBLIGATION_KIND.ONE_TIME_APPOINTMENT).length,
        renewalObligations: items.filter((item) => item.obligation.kind === LEGACY_OBLIGATION_KIND.RENEWAL_RESERVED).length,
        activeHolds: items.filter((item) => item.obligation.kind === LEGACY_OBLIGATION_KIND.ACTIVE_HOLD).length,
        unscheduledEntitlements: items.filter((item) => has(item, MIGRATION_FINDING.MISSING_SCHEDULE)).length,
        missingDurations: items.filter((item) => has(item, MIGRATION_FINDING.MISSING_DURATION) || has(item, MIGRATION_FINDING.UNTRUSTED_DURATION)).length,
        duplicateLegacyDebits: items.filter((item) => has(item, MIGRATION_FINDING.DUPLICATE_LEGACY_DEBIT) || has(item, MIGRATION_FINDING.DUPLICATE_OBLIGATION)).length,
        unknownPayments: items.filter((item) => has(item, MIGRATION_FINDING.UNKNOWN_PAYMENT)).length,
        pendingPayments: items.filter((item) => has(item, MIGRATION_FINDING.PENDING_PAYMENT)).length,
        obligationsToMigrate: migrating.length,
        crewMinutesToMigrate: migrating.reduce((sum, item) => sum + (item.obligation.durationMinutes ?? 0), 0),
        capacityDeficitMinutes: items.reduce((sum, item) => sum + item.deficitMinutes, 0),
        noSupplyObligations: items.filter((item) => has(item, MIGRATION_FINDING.NO_SUPPLY)).length,
        blockingFindings,
        eligibleForActivation: blockingFindings === 0,
      };
    });
    const findings = simulated.flatMap((item) => item.findings);
    return {
      dryRun: true,
      migrationId: migrationIdFor(scope.scopeId, sourceSnapshotId),
      scopeId: scope.scopeId,
      sourceSnapshotId,
      policyVersion: MIGRATION_POLICY_VERSION,
      communities,
      findings,
      totals: {
        obligations: new Set(simulated.map((item) => item.obligation.obligationId)).size,
        migrate: simulated.filter((item) => item.disposition === OBLIGATION_DISPOSITION.MIGRATE).length,
        preserve: simulated.filter((item) => item.disposition === OBLIGATION_DISPOSITION.PRESERVE).length,
        exception: simulated.filter((item) => item.disposition === OBLIGATION_DISPOSITION.EXCEPTION).length,
        crewMinutes: simulated
          .filter((item) => item.disposition === OBLIGATION_DISPOSITION.MIGRATE)
          .reduce((sum, item) => sum + (item.obligation.durationMinutes ?? 0), 0),
        blockingFindings: findings.filter((finding) => BLOCKING_FINDINGS.has(finding.code)).length,
      },
    };
  }

  /** Takes the lease when free or expired and bumps the fencing token. */
  private async claim(migrationId: string): Promise<MigrationRun | null> {
    const run = await this.requireRun(migrationId);
    const now = this.nowIso();
    if (run.status !== MIGRATION_RUN_STATUS.ASSESSED && run.status !== MIGRATION_RUN_STATUS.MIGRATING) return null;
    if (run.leaseToken && run.leaseExpiresAt && run.leaseExpiresAt > now) return null;
    const next: MigrationRun = {
      ...run,
      status: MIGRATION_RUN_STATUS.MIGRATING,
      leaseToken: this.newId(),
      leaseExpiresAt: this.after(LEASE_SECONDS),
      fencingToken: run.fencingToken + 1,
      retryCount: run.leaseToken ? run.retryCount + 1 : run.retryCount,
      version: run.version + 1,
      updatedAt: now,
    };
    try {
      await this.repository.transact([this.repository.migrationRunPutAction(next, run.version)]);
      return next;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return null;
      throw error;
    }
  }

  private async release(run: MigrationRun, reason: string): Promise<MigrationRun> {
    const current = await this.requireRun(run.migrationId);
    if (current.leaseToken !== run.leaseToken) return current;
    const next = { ...current, leaseToken: undefined, leaseExpiresAt: undefined, lastError: reason, version: current.version + 1, updatedAt: this.nowIso() };
    try {
      await this.repository.transact([this.repository.migrationRunPutAction(next, current.version)]);
      return next;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return this.requireRun(run.migrationId);
      throw error;
    }
  }

  private async applyObligation(
    run: MigrationRun,
    record: MigrationObligationRecord,
    pools: readonly CapacityPool[],
  ): Promise<'applied' | 'exception' | 'skipped' | 'leaseLost'> {
    const obligation = record.obligation;
    const pool = this.poolFor(obligation, pools);
    for (let attempt = 0; attempt <= MAX_BUCKET_RETRIES; attempt += 1) {
      const now = this.nowIso();
      // Reservation ids derive from the obligation, so a re-run from a corrected snapshot finds earlier placements.
      const placed = await this.repository.getAllocation(migratedReservationId(obligation.obligationId), 0, 0);
      if (placed) return this.adopt(run, record, placed, now);
      const choice = pool ? chooseBucket(obligation, await this.bucketsFor(pool, obligation.serviceDate!)) : undefined;
      if (!pool || !choice) {
        return this.recordException(run, record, MIGRATION_FINDING.NO_SUPPLY, 'no V2 supply in the visit window', now);
      }
      const minutes = obligation.durationMinutes!;
      const bucket = choice.bucket;
      const renewal = obligation.kind === LEGACY_OBLIGATION_KIND.RENEWAL_RESERVED ? minutes : 0;
      const nextBucket: CapacityBucket = {
        ...rebalanceDemand(bucket, bucket.heldMinutes, bucket.soldMinutes + minutes),
        ...(renewal ? { renewalReservedMinutes: (bucket.renewalReservedMinutes ?? 0) + renewal } : {}),
        version: bucket.version + 1,
        updatedAt: now,
      };
      const reservationId = migratedReservationId(obligation.obligationId);
      const allocation: ReservationAllocation = {
        reservationId,
        ordinal: 0,
        part: 0,
        allocationLineId: `legacy:${obligation.obligationId}`,
        occurrenceId: obligation.visitId ?? obligation.bookingId ?? obligation.obligationId,
        billingCycle: obligation.billingCycle ?? 1,
        serviceId: obligation.serviceId,
        serviceDate: obligation.serviceDate!,
        capacityPoolId: bucket.capacityPoolId,
        date: bucket.date,
        crewId: bucket.crewId,
        blockId: bucket.blockId,
        crewMinutes: minutes,
        expectedSupplyRevision: bucket.inventoryRevision,
        spanOut: false,
        chunkIndex: 0,
        status: this.allocationStatusFor(obligation),
        migrationId: run.migrationId,
        version: 1,
        updatedAt: now,
      };
      const findings =
        choice.deficitMinutes > 0
          ? [...record.findings, { obligationId: obligation.obligationId, code: MIGRATION_FINDING.CAPACITY_DEFICIT, detail: `${choice.deficitMinutes} minutes short` }]
          : record.findings;
      const migrated: MigrationObligationRecord = {
        ...record,
        status: MIGRATION_OBLIGATION_STATUS.MIGRATED,
        findings,
        reservationId,
        capacityPoolId: bucket.capacityPoolId,
        date: bucket.date,
        crewId: bucket.crewId,
        blockId: bucket.blockId,
        crewMinutes: minutes,
        deficitMinutes: choice.deficitMinutes,
        migratedAt: now,
        version: record.version + 1,
      };
      try {
        await this.repository.transact([
          this.repository.migrationProgressAction(run, { checkpoint: record.ordinal + 1, migrated: 1, crewMinutes: minutes, deficitMinutes: choice.deficitMinutes }, now),
          this.repository.obligationPutAction(migrated, record.version),
          this.repository.allocationCreateAction(allocation),
          this.repository.bucketReplaceAction(nextBucket, bucket.version),
        ]);
        recordCapacityMetric(CAPACITY_METRIC.LEGACY_MIGRATION_APPLIED);
        if (choice.deficitMinutes > 0) {
          recordCapacityMetric(CAPACITY_METRIC.LEGACY_MIGRATION_DEFICIT_MINUTES, choice.deficitMinutes);
          // The obligation is kept (the customer already paid); the bucket is now overcommitted and blocks sales.
          await this.conflicts.open(
            {
              capacityPoolId: bucket.capacityPoolId,
              kind: CONFLICT_KIND.UNRESOLVED_LEGACY_OBLIGATIONS,
              date: bucket.date,
              crewId: bucket.crewId,
              blockId: bucket.blockId,
              details: { obligationId: obligation.obligationId, deficitMinutes: choice.deficitMinutes, migrationId: run.migrationId },
            },
            now,
          );
        }
        return 'applied';
      } catch (error) {
        if (isTransactionContention(error)) continue;
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
        const failed = failedIndexes(error);
        if (failed.includes(0)) {
          recordCapacityMetric(CAPACITY_METRIC.LEGACY_MIGRATION_LEASE_LOST);
          return 'leaseLost';
        }
        if (failed.includes(1)) return 'skipped';
        if (failed.includes(2) || failed.includes(3)) continue;
        throw error;
      }
    }
    return this.recordException(run, record, MIGRATION_FINDING.CAPACITY_DEFICIT, 'bucket kept changing; retry the run', this.nowIso());
  }

  /** Records an obligation an earlier run already placed; its bucket already counts it, so no bucket write. */
  private async adopt(
    run: MigrationRun,
    record: MigrationObligationRecord,
    placed: ReservationAllocation,
    now: string,
  ): Promise<'applied' | 'exception' | 'skipped' | 'leaseLost'> {
    if (placed.crewMinutes !== record.obligation.durationMinutes) {
      return this.recordException(
        run,
        record,
        MIGRATION_FINDING.UNTRUSTED_DURATION,
        `already migrated with ${placed.crewMinutes} minutes by ${placed.migrationId ?? 'an earlier run'}`,
        now,
      );
    }
    const adopted: MigrationObligationRecord = {
      ...record,
      status: MIGRATION_OBLIGATION_STATUS.MIGRATED,
      reservationId: placed.reservationId,
      capacityPoolId: placed.capacityPoolId,
      date: placed.date,
      crewId: placed.crewId,
      blockId: placed.blockId,
      crewMinutes: placed.crewMinutes,
      deficitMinutes: 0,
      migratedAt: now,
      ...(placed.migrationId ? { adoptedFromMigrationId: placed.migrationId } : {}),
      version: record.version + 1,
    };
    try {
      await this.repository.transact([
        this.repository.migrationProgressAction(run, { checkpoint: record.ordinal + 1, migrated: 1, crewMinutes: placed.crewMinutes, deficitMinutes: 0 }, now),
        this.repository.obligationPutAction(adopted, record.version),
      ]);
      recordCapacityMetric(CAPACITY_METRIC.LEGACY_MIGRATION_APPLIED);
      return 'applied';
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      if (failedIndexes(error).includes(0)) {
        recordCapacityMetric(CAPACITY_METRIC.LEGACY_MIGRATION_LEASE_LOST);
        return 'leaseLost';
      }
      return 'skipped';
    }
  }

  private async recordException(
    run: MigrationRun,
    record: MigrationObligationRecord,
    code: MigrationFinding['code'],
    detail: string,
    now: string,
  ): Promise<'exception' | 'leaseLost' | 'skipped'> {
    const next: MigrationObligationRecord = {
      ...record,
      status: MIGRATION_OBLIGATION_STATUS.EXCEPTION,
      findings: [...record.findings, { obligationId: record.obligationId, code, detail }],
      version: record.version + 1,
    };
    try {
      await this.repository.transact([
        this.repository.migrationProgressAction(run, { checkpoint: record.ordinal + 1, migrated: 0, crewMinutes: 0, deficitMinutes: 0 }, now),
        this.repository.obligationPutAction(next, record.version),
      ]);
      recordCapacityMetric(CAPACITY_METRIC.LEGACY_MIGRATION_EXCEPTION);
      return 'exception';
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      return failedIndexes(error).includes(0) ? 'leaseLost' : 'skipped';
    }
  }
}
