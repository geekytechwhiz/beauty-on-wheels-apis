import '../testing/capacity-test-env.test-helper';

import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import type { CapacityInventoryConfig } from '../config';
import { ACTIVATION_STATE, ACTIVATION_STRATEGY, CAPACITY_ENGINE } from '../domain/activation';
import { BUCKET_STATUS, SNAPSHOT_SOURCE } from '../domain/constants';
import {
  DURATION_SOURCE,
  LEGACY_OBLIGATION_KIND,
  LEGACY_PAYMENT_STATUS,
  MIGRATION_FINDING,
  migratedReservationId,
  type LegacyObligation,
} from '../domain/legacy-migration';
import type { CapacityScopeObligationsSummary } from '@api-hub/event-platform';

import { AvailabilityKeyBuilder } from '../../domain/keys';
import { FRESH_INIT_CHECK } from '../domain/fresh-init';
import { PAYMENT_DISPOSITION } from '../domain/reservation-constants';
import { CAPACITY_ERROR, CapacityReservationError, capacityError } from '../domain/reservation-errors';
import type { BookingObligationsProvider } from '../integrations/booking-obligations.client';
import { LegacyCapacityClosedError, RegistryLegacySalesGuard } from './legacy-sales-guard';
import type { AllocationManifest } from '../domain/reservation-records';
import { CapacityActivationRepository, MIGRATION_RUN_STATUS, type MigrationRun } from '../repositories/capacity-activation.repository';
import type { TransactAction } from '../repositories/capacity-inventory.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationPlanningService } from './allocation-planning.service';
import { CapacityActivationService } from './capacity-activation.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CapacityReservationService } from './capacity-reservation.service';
import { CommitmentIntakeService, INTAKE_OUTCOME } from './commitment-intake.service';
import { LegacyMigrationService, type MigrationAssessment } from './legacy-migration.service';
import { RenewalCapacityService } from './renewal-capacity.service';
import { ReservationAuditService } from './reservation-audit.service';

jest.setTimeout(180_000);

const store = createCapacityTestStore();
const POOL = 'pool-1';
const SCOPE = 'scope-community-1';
const VISIT_DATE = '2027-01-05';

let clock: FakeClock;
let config: CapacityInventoryConfig;
let repository: CapacityActivationRepository;
let generation: CapacityGenerationService;
let intake: CommitmentIntakeService;
let activation: CapacityActivationService;
let migration: LegacyMigrationService;
let planning: AllocationPlanningService;
let reservations: CapacityReservationService;
let audit: ReservationAuditService;

/** Runs a hook after the n-th hold chunk commits, to interleave an operator action mid-hold. */
class InterleavingRepository extends CapacityActivationRepository {
  afterChunk?: { index: number; run: () => Promise<void> };
  chunks = 0;

  override async transact(actions: TransactAction[]): Promise<void> {
    await super.transact(actions);
    const isChunk = actions.some((action) => String((action.Put?.Item as { SK?: string } | undefined)?.SK ?? '').startsWith('CHUNK#'));
    if (!isChunk) return;
    this.chunks += 1;
    if (this.afterChunk && this.chunks === this.afterChunk.index) {
      const hook = this.afterChunk;
      this.afterChunk = undefined;
      await hook.run();
    }
  }
}

function cleanBookingSummary(): CapacityScopeObligationsSummary {
  return {
    snapshotAt: '2027-01-04T00:30:00.000Z',
    complete: true,
    paidPlans: 0,
    pendingPaymentPlans: 0,
    openPaymentAttempts: 0,
    activeBookings: 0,
    activeVisits: 0,
    samples: { paidPlanIds: [], pendingPaymentPlanIds: [], paymentIds: [], bookingIds: [], visitIds: [] },
  };
}

class FakeBookingObligations implements BookingObligationsProvider {
  summary = cleanBookingSummary();
  unavailable = false;
  calls = 0;

  async summarize(): Promise<CapacityScopeObligationsSummary> {
    this.calls += 1;
    if (this.unavailable) throw capacityError(CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE, 'booking down');
    return this.summary;
  }
}

let bookings: FakeBookingObligations;

function wire(overrides: Partial<CapacityInventoryConfig> = {}) {
  config = testConfig({
    horizonMonths: 2,
    maxFutureStartDays: 7,
    reservationMode: 'nonProduction',
    deploymentStage: 'test',
    activationAllowedStages: ['test'],
    migrationApplyStages: ['test'],
    ...overrides,
  });
  repository = new InterleavingRepository();
  generation = new CapacityGenerationService(repository, config, clock);
  intake = new CommitmentIntakeService(repository, generation, config, clock);
  activation = new CapacityActivationService(repository, config, clock, bookings, sequentialIds('assessment'));
  migration = new LegacyMigrationService(repository, config, clock, sequentialIds('lease'));
  const catalog = new FakeCatalog();
  planning = new AllocationPlanningService(repository, catalog, config, clock, sequentialIds('manifest'));
  reservations = new CapacityReservationService(
    repository,
    config,
    clock,
    { getDisposition: async () => PAYMENT_DISPOSITION.UNKNOWN },
    sequentialIds('rsv'),
  );
  audit = new ReservationAuditService(repository, config, clock);
}

async function ingestAndGenerate(supply: VendorCommitmentSupply) {
  const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: `evt-${supply.commitmentId}-${supply.commitmentVersion}`, correlationId: 'corr' });
  expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
  expect((await generation.run(supply.capacityPoolId, result.revision as number, 600_000)).outcome).toBe('ready');
}

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  bookings = new FakeBookingObligations();
  wire();
  await ingestAndGenerate(buildSupply());
});

afterAll(async () => {
  await store.teardown();
});

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CapacityReservationError) return error.reservationCode;
    throw error;
  }
  throw new Error('expected a capacity rejection');
}

function visit(id: string, overrides: Partial<LegacyObligation> = {}): LegacyObligation {
  return {
    obligationId: `visit:${id}`,
    kind: LEGACY_OBLIGATION_KIND.PAID_VISIT,
    communityId: 'community-1',
    vendorId: 'vendor-1',
    customerId: `customer-${id}`,
    planId: `plan-${id}`,
    visitId: id,
    vehicleId: `vehicle-${id}`,
    paymentId: `payment-${id}`,
    paymentStatus: LEGACY_PAYMENT_STATUS.CAPTURED,
    serviceId: 'service-1',
    billingCycle: 1,
    serviceDate: VISIT_DATE,
    windowStart: '09:00',
    windowEnd: '13:00',
    timezone: 'Asia/Kolkata',
    durationMinutes: 60,
    durationSource: DURATION_SOURCE.SNAPSHOT,
    legacyDebitCount: 1,
    ...overrides,
  };
}

async function createScope(strategy: string = ACTIVATION_STRATEGY.LEGACY_MIGRATION, pools: string[] = [POOL]) {
  return activation.createScope({
    scopeId: SCOPE,
    communityIds: ['community-1'],
    vendorIds: ['vendor-1'],
    capacityPoolIds: pools,
    strategy,
    actor: 'operator-a',
  });
}

async function soldOnVisitDate(): Promise<number> {
  const buckets = await repository.listBuckets(POOL, '2027-01', VISIT_DATE, VISIT_DATE);
  return buckets.reduce((sum, bucket) => sum + bucket.soldMinutes, 0);
}

async function applyMigration(obligations: LegacyObligation[], snapshot = 'snap-1'): Promise<MigrationRun> {
  await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
  const started = (await migration.start({
    scopeId: SCOPE,
    sourceSnapshotId: snapshot,
    sourceWatermark: '2027-01-04T00:00:00.000Z',
    obligations,
    dryRun: false,
    confirmScopeId: SCOPE,
    actor: 'operator-a',
    approvedBy: 'operator-b',
  })) as MigrationRun;
  return migration.run({ migrationId: started.migrationId });
}

async function activate(run?: MigrationRun) {
  if (run) await activation.attachMigration({ scopeId: SCOPE, migrationId: run.migrationId, actor: 'operator-a' });
  await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.READY_FOR_ACTIVATION, actor: 'operator-a' });
  return activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.AUTHORITATIVE, actor: 'operator-a', approvedBy: 'operator-b' });
}

async function prepareManifest(suffix: string, autoRenew = false): Promise<AllocationManifest> {
  return planning.prepare({
    planId: `plan-${suffix}`,
    customerId: `customer-${suffix}`,
    communityId: 'community-1',
    offeringId: 'offering-1',
    vehicleType: 'sedan',
    visitWindowId: 'morning',
    planningStartDate: '2027-01-04',
    autoRenew,
    idempotencyKey: `prepare-${suffix}`,
  });
}

function holdInput(manifest: AllocationManifest) {
  return {
    manifestId: manifest.manifestId,
    manifestChecksum: manifest.checksum,
    planId: manifest.planId,
    customerId: manifest.customerId,
    paymentAttemptId: `pay-${manifest.manifestId}`,
    paymentAssociation: 'none',
    idempotencyKey: `hold-${manifest.manifestId}`,
  };
}

describe('Phase 6 legacy obligation migration', () => {
  it('dry-run is the default and writes nothing (P6-T01)', async () => {
    await createScope();
    const before = await soldOnVisitDate();
    const result = (await migration.start({
      scopeId: SCOPE,
      sourceSnapshotId: 'snap-1',
      sourceWatermark: '2027-01-04T00:00:00.000Z',
      obligations: [visit('v1'), visit('v2')],
      actor: 'operator-a',
    })) as MigrationAssessment;
    expect(result.dryRun).toBe(true);
    expect(result.totals).toMatchObject({ obligations: 2, migrate: 2, crewMinutes: 120, blockingFindings: 0 });
    expect(result.communities[0]).toMatchObject({ communityId: 'community-1', futurePaidVisits: 2, paidPlans: 2, eligibleForActivation: true });
    expect(await repository.getMigrationRun(result.migrationId)).toBeNull();
    expect(await soldOnVisitDate()).toBe(before);
  });

  it('refuses apply without stage permission, scope confirmation, a second approver and closed sales (P6-T02)', async () => {
    await createScope();
    const base = {
      scopeId: SCOPE,
      sourceSnapshotId: 'snap-1',
      sourceWatermark: 'w',
      obligations: [visit('v1')],
      dryRun: false,
      confirmScopeId: SCOPE,
      actor: 'operator-a',
      approvedBy: 'operator-b',
    };
    expect(await rejectionCode(migration.start(base))).toBe('MIGRATION_NOT_AUTHORIZED');
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    expect(await rejectionCode(migration.start({ ...base, confirmScopeId: 'other' }))).toBe('MIGRATION_NOT_AUTHORIZED');
    expect(await rejectionCode(migration.start({ ...base, approvedBy: 'operator-a' }))).toBe('MIGRATION_NOT_AUTHORIZED');
    wire({ migrationApplyStages: [] });
    expect(await rejectionCode(migration.start(base))).toBe('MIGRATION_NOT_AUTHORIZED');
  });

  it('migrates paid visits, renewals and one-time appointments exactly once and verifies balances (P6-T03, P6-T04)', async () => {
    await createScope();
    const before = await soldOnVisitDate();
    const run = await applyMigration([
      visit('v1'),
      visit('r1', { kind: LEGACY_OBLIGATION_KIND.RENEWAL_RESERVED, paymentStatus: LEGACY_PAYMENT_STATUS.NOT_APPLICABLE, billingCycle: 2 }),
      visit('o1', { obligationId: 'booking:o1', kind: LEGACY_OBLIGATION_KIND.ONE_TIME_APPOINTMENT, planId: undefined, bookingId: 'o1' }),
    ]);
    expect(run.status).toBe(MIGRATION_RUN_STATUS.VERIFIED);
    expect(run).toMatchObject({ migratedObligations: 3, migratedCrewMinutes: 180, deficitMinutes: 0, blockingFindings: 0, driftBuckets: 0 });
    expect(await soldOnVisitDate()).toBe(before + 180);
    const renewal = await repository.getAllocation(migratedReservationId('visit:r1'), 0, 0);
    expect(renewal).toMatchObject({ status: 'renewalReserved', crewMinutes: 60, migrationId: run.migrationId });
    const drift = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-01-04', toDate: '2027-01-31' }, { recordConflicts: false });
    expect(drift.drift).toHaveLength(0);

    // Re-running the same run or restarting it never debits again.
    await migration.run({ migrationId: run.migrationId });
    await migration.start({
      scopeId: SCOPE,
      sourceSnapshotId: 'snap-1',
      sourceWatermark: 'w',
      obligations: [visit('v1'), visit('r1'), visit('o1')],
      dryRun: false,
      confirmScopeId: SCOPE,
      actor: 'operator-a',
      approvedBy: 'operator-b',
    });
    expect(await soldOnVisitDate()).toBe(before + 180);
  });

  it('counts duplicate legacy debits and duplicate exports once (P6-T05, P6-T06)', async () => {
    await createScope();
    const before = await soldOnVisitDate();
    const run = await applyMigration([visit('v1', { legacyDebitCount: 2 }), visit('v1')]);
    expect(run.status).toBe(MIGRATION_RUN_STATUS.VERIFIED);
    expect(run.migratedCrewMinutes).toBe(60);
    expect(await soldOnVisitDate()).toBe(before + 60);
  });

  it('blocks on missing durations, unknown payments and active holds; preserves unscheduled entitlements (P6-T07, P6-T08, P6-T09)', async () => {
    await createScope();
    const run = await applyMigration([
      visit('v1'),
      visit('nodur', { durationMinutes: undefined }),
      visit('legacyslots', { durationSource: undefined }),
      visit('unknown', { paymentStatus: LEGACY_PAYMENT_STATUS.UNKNOWN }),
      visit('hold', { kind: LEGACY_OBLIGATION_KIND.ACTIVE_HOLD, paymentStatus: LEGACY_PAYMENT_STATUS.PENDING }),
      visit('later', { kind: LEGACY_OBLIGATION_KIND.UNSCHEDULED_ENTITLEMENT, serviceDate: undefined }),
    ]);
    expect(run.migratedObligations).toBe(1);
    expect(run.blockingFindings).toBeGreaterThanOrEqual(4);
    expect(run.unknownPayments).toBe(2);
    const later = await repository.getObligation(run.migrationId, 'visit:later');
    expect(later).toMatchObject({ status: 'preserved' });
    expect(later?.findings.map((finding) => finding.code)).toContain(MIGRATION_FINDING.MISSING_SCHEDULE);

    await activation.attachMigration({ scopeId: SCOPE, migrationId: run.migrationId, actor: 'operator-a' });
    expect(await rejectionCode(activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.READY_FOR_ACTIVATION, actor: 'operator-a' }))).toBe(
      'ACTIVATION_GATES_FAILED',
    );
  });

  it('a re-run from a corrected snapshot adopts earlier placements, clears the block and never debits twice (P6-T36)', async () => {
    await createScope();
    const before = await soldOnVisitDate();
    const first = await applyMigration([visit('v1'), visit('unknown', { paymentStatus: LEGACY_PAYMENT_STATUS.UNKNOWN })]);
    expect(first).toMatchObject({ migratedObligations: 1, unknownPayments: 1 });
    expect(await soldOnVisitDate()).toBe(before + 60);

    const corrected = [visit('v1'), visit('unknown', { paymentStatus: LEGACY_PAYMENT_STATUS.CAPTURED })];
    const started = (await migration.start({
      scopeId: SCOPE,
      sourceSnapshotId: 'snap-2',
      sourceWatermark: '2027-01-04T01:00:00.000Z',
      obligations: corrected,
      dryRun: false,
      confirmScopeId: SCOPE,
      actor: 'operator-a',
      approvedBy: 'operator-b',
    })) as MigrationRun;
    expect(started.migrationId).not.toBe(first.migrationId);
    const second = await migration.run({ migrationId: started.migrationId });
    expect(second).toMatchObject({ status: MIGRATION_RUN_STATUS.VERIFIED, migratedObligations: 2, blockingFindings: 0, unknownPayments: 0, driftBuckets: 0 });
    expect(await repository.getObligation(second.migrationId, 'visit:v1')).toMatchObject({ status: 'migrated', adoptedFromMigrationId: first.migrationId });
    expect(await soldOnVisitDate()).toBe(before + 120);

    // A corrected snapshot that changes an already-placed duration is an exception, not a silent second debit.
    const changed = (await migration.start({
      scopeId: SCOPE,
      sourceSnapshotId: 'snap-3',
      sourceWatermark: '2027-01-04T02:00:00.000Z',
      obligations: [visit('v1', { durationMinutes: 90 })],
      dryRun: false,
      confirmScopeId: SCOPE,
      actor: 'operator-a',
      approvedBy: 'operator-b',
    })) as MigrationRun;
    const third = await migration.run({ migrationId: changed.migrationId });
    expect(third.migratedObligations).toBe(0);
    expect((await repository.getObligation(third.migrationId, 'visit:v1'))?.status).toBe('exception');
    expect(await soldOnVisitDate()).toBe(before + 120);

    await activation.attachMigration({ scopeId: SCOPE, migrationId: second.migrationId, actor: 'operator-a' });
    expect((await activation.verify({ scopeId: SCOPE })).gateResults.find((gate) => gate.gate === 'migrationVerified')?.passed).toBe(true);
  });

  it('keeps an obligation that does not fit, records the deficit and blocks sales (P6-T10)', async () => {
    await createScope();
    const huge = visit('big', { durationMinutes: 2_000 });
    const run = await applyMigration([huge]);
    expect(run.migratedObligations).toBe(1);
    expect(run.deficitMinutes).toBeGreaterThan(0);
    expect(run.blockingFindings).toBe(1);
    const record = await repository.getObligation(run.migrationId, huge.obligationId);
    const bucket = await repository.getBucket({ capacityPoolId: POOL, date: VISIT_DATE, crewId: record!.crewId!, blockId: record!.blockId! });
    expect(bucket?.status).toBe(BUCKET_STATUS.OVERCOMMITTED);
    expect(bucket?.availableMinutes).toBe(0);
  });

  it('fences a stale worker whose lease was taken over (P6-T11)', async () => {
    await createScope();
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    const started = (await migration.start({
      scopeId: SCOPE,
      sourceSnapshotId: 'snap-1',
      sourceWatermark: 'w',
      obligations: [visit('v1'), visit('v2')],
      dryRun: false,
      confirmScopeId: SCOPE,
      actor: 'operator-a',
      approvedBy: 'operator-b',
    })) as MigrationRun;
    // Worker A claims, then its lease expires; worker B takes over and bumps the fencing token.
    const stale = { ...started, leaseToken: 'stale', fencingToken: started.fencingToken + 1 };
    const action = repository.migrationProgressAction(stale, { checkpoint: 1, migrated: 1, crewMinutes: 60, deficitMinutes: 0 }, clock.now().toISOString());
    await expect(repository.transact([action])).rejects.toThrow();
    const finished = await migration.run({ migrationId: started.migrationId });
    expect(finished.status).toBe(MIGRATION_RUN_STATUS.VERIFIED);
    expect(finished.migratedCrewMinutes).toBe(120);
  });
});

describe('Phase 6 activation registry', () => {
  it('routes legacy without a scope, closes sales while migrating and pins existing records (P6-T12)', async () => {
    expect((await activation.resolveRoute({ communityId: 'community-1' })).engine).toBe(CAPACITY_ENGINE.LEGACY);
    await createScope();
    expect((await activation.resolveRoute({ communityId: 'community-1' })).engine).toBe(CAPACITY_ENGINE.LEGACY);
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    expect((await activation.resolveRoute({ communityId: 'community-1' })).engine).toBe('closed');
    expect((await activation.resolveRoute({ communityId: 'community-1', pinnedEngine: 'legacy' })).engine).toBe(CAPACITY_ENGINE.LEGACY);
  });

  it('never lets two scopes claim one community or pool (P6-T13)', async () => {
    await createScope();
    expect(
      await rejectionCode(
        activation.createScope({
          scopeId: 'scope-other',
          communityIds: ['community-1'],
          vendorIds: ['vendor-1'],
          capacityPoolIds: [POOL],
          strategy: ACTIVATION_STRATEGY.FRESH_INIT,
          actor: 'operator-a',
        }),
      ),
    ).toBe('ACTIVATION_TRANSITION_INVALID');
  });

  it('refuses activation when a crew is shared with a pool outside the scope (P6-T14)', async () => {
    await ingestAndGenerate(buildSupply({ commitmentId: 'commitment-2', communityId: 'community-2', capacityPoolId: 'pool-2' }));
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    const verdict = await activation.verify({ scopeId: SCOPE });
    expect(verdict.ready).toBe(false);
    expect(verdict.gateResults.find((gate) => gate.gate === 'sharedCrewClosure')).toMatchObject({ passed: false });
  });

  it('requires the stage allowlist and a second approver to become authoritative (P6-T20)', async () => {
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.READY_FOR_ACTIVATION, actor: 'operator-a' });
    expect(await rejectionCode(activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.AUTHORITATIVE, actor: 'operator-a' }))).toBe(
      'ACTIVATION_GATES_FAILED',
    );
    expect(
      await rejectionCode(activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.AUTHORITATIVE, actor: 'operator-a', approvedBy: 'operator-a' })),
    ).toBe('ACTIVATION_TRANSITION_INVALID');
    wire({ activationAllowedStages: [] });
    expect(
      await rejectionCode(activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.AUTHORITATIVE, actor: 'operator-a', approvedBy: 'operator-b' })),
    ).toBe('ACTIVATION_GATES_FAILED');
    wire();
    const active = await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.AUTHORITATIVE, actor: 'operator-a', approvedBy: 'operator-b' });
    expect(active).toMatchObject({ state: 'authoritative', newSalesEngine: 'v2', approvedBy: 'operator-b' });
    expect(await repository.getPoolFence(POOL)).toMatchObject({ salesOpen: true, activationVersion: active.activationVersion });
    expect((await activation.resolveRoute({ communityId: 'community-1' })).engine).toBe(CAPACITY_ENGINE.V2);
  });

  it('scoped mode sells only on authoritative pools; a migrated scope sells around migrated obligations (P6-T21)', async () => {
    wire({ reservationMode: 'scoped' });
    const manifest = await prepareManifest('a');
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('CAPACITY_SALES_CLOSED');

    await createScope();
    const run = await applyMigration([visit('v1')]);
    await activate(run);
    const held = await reservations.hold(holdInput(await prepareManifest('b')));
    expect(held.status).toBe('held');
    expect((await activation.getScope(SCOPE)).firstV2SaleAt).toBeDefined();
    const drift = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-01-04', toDate: '2027-02-28' }, { recordConflicts: false });
    expect(drift.drift).toHaveLength(0);
  });

  it('a pause mid-hold rolls the hold back atomically (P6-T22)', async () => {
    wire({ reservationMode: 'scoped', reservationChunkMaxWrites: 4 });
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    await activate();
    const manifest = await prepareManifest('pause');
    (repository as InterleavingRepository).afterChunk = {
      index: 1,
      run: async () => {
        await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.SALES_PAUSED, actor: 'operator-a', reason: 'incident' });
      },
    };
    expect(await rejectionCode(reservations.hold(holdInput(manifest)))).toBe('CAPACITY_SALES_CLOSED');
    const drift = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-01-04', toDate: '2027-02-28' }, { recordConflicts: false });
    expect(drift.drift).toHaveLength(0);
    const buckets = await repository.listBuckets(POOL, '2027-01', '2027-01-04', '2027-01-31');
    expect(buckets.reduce((sum, bucket) => sum + bucket.heldMinutes, 0)).toBe(0);
  });

  it('EG-S08 EG-N08 a pause refuses new holds while a held checkout finishes and an existing plan renews', async () => {
    wire({ reservationMode: 'scoped' });
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    await activate();
    const input = holdInput(await prepareManifest('held', true));
    const held = await reservations.hold(input);
    const refused = await prepareManifest('new');
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.SALES_PAUSED, actor: 'operator-a', reason: 'sales closed' });

    expect(await rejectionCode(reservations.hold(holdInput(refused)))).toBe('CAPACITY_SALES_CLOSED');
    await reservations.confirm({
      reservationId: held.reservationId, paymentAttemptId: input.paymentAttemptId, confirmationReference: 'order-1',
      paidBillingCycles: [1], idempotencyKey: 'confirm-held',
    });
    const renewed = await new RenewalCapacityService(repository, config, clock).confirmCycle({
      reservationId: held.reservationId, billingCycle: 2, confirmationReference: 'order-2', idempotencyKey: 'renew-2',
    });
    expect(renewed).toMatchObject({ status: 'confirmed', paidBillingCycles: [1, 2], renewalReservedMinutes: 0 });
  });

  it('allows rollback to legacy before the first V2 sale and refuses it after (P6-T23, P6-T24)', async () => {
    wire({ reservationMode: 'scoped' });
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    await activate();
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.SALES_PAUSED, actor: 'operator-a' });
    const rolledBack = await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.LEGACY, actor: 'operator-a' });
    expect(rolledBack.newSalesEngine).toBe('legacy');
    expect(await repository.getPoolFence(POOL)).toMatchObject({ salesOpen: false });

    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    await activate();
    await reservations.hold(holdInput(await prepareManifest('sold')));
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.SALES_PAUSED, actor: 'operator-a' });
    expect(await rejectionCode(activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.LEGACY, actor: 'operator-a' }))).toBe(
      'ACTIVATION_TRANSITION_INVALID',
    );
    const history = await repository.listHistory(SCOPE, 50);
    expect(history.length).toBeGreaterThanOrEqual(8);
  });
});

describe('Fresh initialization (verified clean scope, no legacy migration)', () => {
  async function freshScopeClosed() {
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
  }

  async function putLegacyHold(vendorId: string, holdId: string) {
    const expiresAt = '2027-01-04T00:40:00.000Z';
    await repository.transact([
      {
        Put: {
          TableName: repository.getTableName(),
          Item: {
            PK: AvailabilityKeyBuilder.dailyPk(vendorId, 'branch-1', '2027-01-04'),
            SK: AvailabilityKeyBuilder.holdSk('slot-1', holdId),
            entityType: 'Hold',
            holdId,
            vendorId,
            status: 'active',
            expiresAt,
            GSI1PK: AvailabilityKeyBuilder.holdExpiryPk(expiresAt.slice(0, 13)),
            GSI1SK: AvailabilityKeyBuilder.holdExpirySk(expiresAt, holdId),
          },
        },
      },
    ]);
  }

  it('computes the proof server-side, rejects caller-asserted counts and requires closed sales (P6-T37)', async () => {
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    expect(await rejectionCode(activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' }))).toBe('ACTIVATION_TRANSITION_INVALID');
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    expect(
      await rejectionCode(activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a', legacyObligationCount: 0, sourceSnapshotId: 'snap-0' })),
    ).toBe('VALIDATION_ERROR');

    const recorded = await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    expect(recorded.assessment).toMatchObject({ verified: true, legacyObligationCount: 0, assessedBy: 'operator-a' });
    expect(recorded.assessment.checks.map((check) => check.check).sort()).toEqual(Object.values(FRESH_INIT_CHECK).sort());
    expect(bookings.calls).toBe(1);

    const verdict = await activation.verify({ scopeId: SCOPE });
    const gates = verdict.gateResults.map((gate) => gate.gate);
    expect(gates).toContain('freshInitVerified');
    expect(gates).not.toContain('migrationVerified');
    expect(verdict.ready).toBe(true);
    expect(await rejectionCode(activation.attachMigration({ scopeId: SCOPE, migrationId: 'any', actor: 'operator-a' }))).toBe('VALIDATION_ERROR');
  });

  it('records paid obligations and outstanding payments from Booking as a failed proof and blocks activation (P6-T38)', async () => {
    await freshScopeClosed();
    bookings.summary = { ...cleanBookingSummary(), paidPlans: 1, pendingPaymentPlans: 2, samples: { ...cleanBookingSummary().samples, paidPlanIds: ['plan-1'] } };
    const recorded = await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    expect(recorded.assessment.verified).toBe(false);
    expect(recorded.assessment.legacyObligationCount).toBe(3);
    expect(recorded.assessment.checks.find((check) => check.check === FRESH_INIT_CHECK.PAID_OBLIGATIONS)).toMatchObject({ count: 1, passed: false, sampleIds: ['plan-1'] });
    expect(recorded.assessment.checks.find((check) => check.check === FRESH_INIT_CHECK.OUTSTANDING_PAYMENT_ATTEMPTS)).toMatchObject({ count: 2, passed: false });
    expect(await rejectionCode(activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.READY_FOR_ACTIVATION, actor: 'operator-a' }))).toBe(
      'ACTIVATION_GATES_FAILED',
    );
  });

  it('treats an incomplete Booking enumeration or an unavailable Booking as not proven (P6-T39)', async () => {
    await freshScopeClosed();
    bookings.unavailable = true;
    expect(await rejectionCode(activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' }))).toBe('DEPENDENCY_UNAVAILABLE');
    expect((await activation.getScope(SCOPE)).freshInitAssessment).toBeUndefined();

    bookings.unavailable = false;
    bookings.summary = { ...cleanBookingSummary(), complete: false };
    const recorded = await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    expect(recorded.assessment.verified).toBe(false);
    expect(recorded.assessment.checks.find((check) => check.check === FRESH_INIT_CHECK.SOURCE_COMPLETE)?.passed).toBe(false);
  });

  it('finds active legacy holds on scope vendors and V2 minutes debited before enrolment (P6-T40)', async () => {
    await putLegacyHold('vendor-1', 'legacy-hold-1');
    await putLegacyHold('vendor-elsewhere', 'legacy-hold-2');
    // A shadow-test hold taken before the pool was enrolled is orphaned once the scope claims the pool.
    await reservations.hold(holdInput(await prepareManifest('orphan')));
    await freshScopeClosed();
    const recorded = await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    expect(recorded.assessment.verified).toBe(false);
    expect(recorded.assessment.checks.find((check) => check.check === FRESH_INIT_CHECK.ACTIVE_LEGACY_RESERVATIONS)).toMatchObject({
      count: 1,
      sampleIds: ['hold:legacy-hold-1'],
    });
    expect(recorded.assessment.checks.find((check) => check.check === FRESH_INIT_CHECK.ORPHANED_ALLOCATIONS)?.count).toBeGreaterThan(0);
  });

  it('re-checks live at activation: an obligation that appears after the recorded proof blocks authoritative (P6-T41)', async () => {
    await freshScopeClosed();
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.READY_FOR_ACTIVATION, actor: 'operator-a' });
    bookings.summary = { ...cleanBookingSummary(), activeBookings: 1, samples: { ...cleanBookingSummary().samples, bookingIds: ['booking-late'] } };
    const code = await rejectionCode(
      activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.AUTHORITATIVE, actor: 'operator-a', approvedBy: 'operator-b' }),
    );
    expect(code).toBe('ACTIVATION_GATES_FAILED');
    const gate = (await activation.getScope(SCOPE)).lastGateResults?.find((result) => result.gate === 'freshInitVerified');
    expect(gate).toMatchObject({ passed: false });
    expect(gate?.detail).toContain('paidObligations=1');
  });

  it('closes legacy slot and visit reservations for a vendor once its scope leaves legacy (P6-T42)', async () => {
    const guard = new RegistryLegacySalesGuard(repository);
    await guard.assertLegacySalesOpen({ vendorId: 'vendor-1' });
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    await guard.assertLegacySalesOpen({ vendorId: 'vendor-1' });
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    await expect(guard.assertLegacySalesOpen({ vendorId: 'vendor-1' })).rejects.toBeInstanceOf(LegacyCapacityClosedError);
    // Unknown vendor in a scoped community is caught through the community pointer.
    await expect(guard.assertLegacySalesOpen({ vendorId: 'vendor-unscoped', communityId: 'community-1' })).rejects.toBeInstanceOf(LegacyCapacityClosedError);
    await guard.assertLegacySalesOpen({ vendorId: 'vendor-unscoped', communityId: 'community-other' });
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    await activate();
    await expect(guard.assertLegacySalesOpen({ vendorId: 'vendor-1' })).rejects.toBeInstanceOf(LegacyCapacityClosedError);
  });

  it('a transition built before the first V2 sale cannot erase the sale marker (P6-T43)', async () => {
    wire({ reservationMode: 'scoped' });
    await freshScopeClosed();
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    await activate();
    const staleRead = await repository.getScope(SCOPE);
    await reservations.hold(holdInput(await prepareManifest('first')));
    expect((await repository.getScope(SCOPE))?.firstV2SaleAt).toBeDefined();
    const staleNext = { ...staleRead!, state: ACTIVATION_STATE.SALES_PAUSED, version: staleRead!.version + 1 };
    await expect(repository.transact([repository.scopePutAction(staleNext, staleRead!.version)])).rejects.toThrow();
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.SALES_PAUSED, actor: 'operator-a' });
    expect((await repository.getScope(SCOPE))?.firstV2SaleAt).toBeDefined();
    expect(await rejectionCode(activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.LEGACY, actor: 'operator-a' }))).toBe(
      'ACTIVATION_TRANSITION_INVALID',
    );
    // Resuming after V2 sales stays possible: V2-owned minutes are not orphaned.
    const resumed = await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.AUTHORITATIVE, actor: 'operator-a', approvedBy: 'operator-b' });
    expect(resumed.state).toBe('authoritative');
  });

  it('claims each vendor for one scope only (P6-T44)', async () => {
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    await ingestAndGenerate(buildSupply({ commitmentId: 'commitment-3', communityId: 'community-3', capacityPoolId: 'pool-3', crewIds: ['crew-z'] }));
    expect(
      await rejectionCode(
        activation.createScope({
          scopeId: 'scope-community-3',
          communityIds: ['community-3'],
          vendorIds: ['vendor-1'],
          capacityPoolIds: ['pool-3'],
          strategy: ACTIVATION_STRATEGY.FRESH_INIT,
          actor: 'operator-a',
        }),
      ),
    ).toBe('ACTIVATION_TRANSITION_INVALID');
  });

  it('closes legacy sales of a scoped vendor in communities outside its scope (P6-T45)', async () => {
    const outside = { communityId: 'community-outside', vendorId: 'vendor-1' };
    expect((await activation.resolveRoute(outside)).engine).toBe(CAPACITY_ENGINE.LEGACY);
    await createScope(ACTIVATION_STRATEGY.FRESH_INIT);
    expect((await activation.resolveRoute(outside)).engine).toBe(CAPACITY_ENGINE.LEGACY);
    await activation.transition({ scopeId: SCOPE, toState: ACTIVATION_STATE.MIGRATION_PENDING, actor: 'operator-a' });
    expect(await activation.resolveRoute(outside)).toMatchObject({ engine: 'closed', scopeId: SCOPE });
    // Without the vendor the community alone still routes legacy; an unscoped vendor is unaffected.
    expect((await activation.resolveRoute({ communityId: 'community-outside' })).engine).toBe(CAPACITY_ENGINE.LEGACY);
    expect((await activation.resolveRoute({ communityId: 'community-outside', vendorId: 'vendor-other' })).engine).toBe(CAPACITY_ENGINE.LEGACY);
    await activation.recordFreshInitAssessment({ scopeId: SCOPE, actor: 'operator-a' });
    await activate();
    expect((await activation.resolveRoute(outside)).engine).toBe('closed');
    expect((await activation.resolveRoute({ communityId: 'community-1', vendorId: 'vendor-1' })).engine).toBe(CAPACITY_ENGINE.V2);
    // Existing plans keep the engine they were sold with.
    expect((await activation.resolveRoute({ ...outside, pinnedEngine: 'legacy' })).engine).toBe(CAPACITY_ENGINE.LEGACY);
  });
});
