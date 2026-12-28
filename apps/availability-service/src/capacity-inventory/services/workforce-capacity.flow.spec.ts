import '../testing/capacity-test-env.test-helper';

import {
  OPEN_ENDED_SUPPLY_DATE,
  WORKFORCE_BASED_CAPACITY,
  type CapacityShortfallDetectedPayload,
  type CommitmentWorkforce,
  type VendorCommitmentSupply,
  VendorCommitmentEventPayloadSchema,
} from '@api-hub/event-platform';

import { CONFLICT_KIND, CONFLICT_STATUS, SNAPSHOT_SOURCE } from '../domain/constants';
import { PAYMENT_DISPOSITION } from '../domain/reservation-constants';
import { CAPACITY_ERROR, CapacityReservationError } from '../domain/reservation-errors';
import { PackageAvailabilityRepository } from '../repositories/package-availability.repository';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { supplyFromEventPayload } from '../domain/supply-snapshot';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { vendorWorkforceEvent as vendorEvent } from '../testing/vendor-workforce-event.test-helper';
import { buildRequirements, FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationPlanningService } from './allocation-planning.service';
import { AllocationTransferService } from './allocation-transfer.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CapacityReservationService } from './capacity-reservation.service';
import { CapacityOverviewService } from './capacity-overview.service';
import { CommitmentIntakeService } from './commitment-intake.service';
import { PackageAvailabilityService } from './package-availability.service';
import { ReservationAuditService } from './reservation-audit.service';
import { WorkforceRebalanceService } from './workforce-rebalance.service';

jest.setTimeout(120_000);

const store = createCapacityTestStore();
const POOL = 'pool-1';
const TEAM = 'team-a';
const MONDAY = '2027-01-04';
const TODAY = '2027-01-04';

let clock: FakeClock;
let repository: CapacityReservationRepository;
let generation: CapacityGenerationService;
let intake: CommitmentIntakeService;
let rebalance: WorkforceRebalanceService;
let reservations: CapacityReservationService;
let audit: ReservationAuditService;
let transfers: AllocationTransferService;
let absences: Array<{ vendorId: string; staffId: string; date: string; status: string }>;
let shortfalls: CapacityShortfallDetectedPayload[];
let publishFails: boolean;
let planIds: () => string;
const config = testConfig({ horizonMonths: 1, maxFutureStartDays: 7, reservationMode: 'nonProduction' });

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock(`${TODAY}T00:30:00.000Z`);
  absences = [];
  shortfalls = [];
  publishFails = false;
  planIds = sequentialIds('manifest');
  repository = new CapacityReservationRepository();
  generation = new CapacityGenerationService(repository, config, clock, {
    listVendorRange: async (vendorId, from, to) =>
      absences.filter((item) => item.vendorId === vendorId && item.date >= from && item.date <= to) as never,
  });
  intake = new CommitmentIntakeService(repository, generation, config, clock);
  rebalance = new WorkforceRebalanceService(repository, generation, clock, async (payload) => {
    if (publishFails) throw new Error('bus unavailable');
    shortfalls.push(payload);
  });
  reservations = new CapacityReservationService(
    repository,
    config,
    clock,
    { getDisposition: async () => PAYMENT_DISPOSITION.UNKNOWN },
    sequentialIds('rsv'),
  );
  audit = new ReservationAuditService(repository, config, clock);
  transfers = new AllocationTransferService(repository, clock, generation);
});

afterAll(() => store.teardown());

type Member = CommitmentWorkforce['members'][number];
const member = (memberId: string, overrides: Partial<Member> = {}): Member => ({
  memberId,
  effectiveFrom: '2027-01-01',
  effectiveTo: null,
  ...overrides,
});
const THREE = [member('staff-1'), member('staff-2'), member('staff-3')];

/** Weekdays 09:00-12:00 with 80% planned utilisation, no end date. */
function teamSupply(
  members: Member[] = THREE,
  overrides: Partial<VendorCommitmentSupply> & { maxVisitsPerDay?: number | null; coverageId?: string } = {},
): VendorCommitmentSupply {
  const { maxVisitsPerDay = null, coverageId = 'coverage-1', ...supply } = overrides;
  return buildSupply({
    crewIds: [TEAM],
    workingIntervals: [{ startTime: '09:00', endTime: '12:00' }],
    breakIntervals: [],
    effectiveTo: OPEN_ENDED_SUPPLY_DATE,
    operationalBufferPercent: 20,
    workforce: { capacityMode: WORKFORCE_BASED_CAPACITY, coverageId, teamId: TEAM, maxVisitsPerDay, members },
    ...supply,
  });
}

async function publish(supply: VendorCommitmentSupply) {
  const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: `evt-${supply.commitmentId}-${supply.commitmentVersion}` });
  expect(result.outcome).toBe('applied');
  await settle();
}

/** Runs generations (and the rebalances they trigger) until no newer revision is requested. */
async function settle() {
  for (let round = 0; round < 6; round += 1) {
    const pool = (await repository.getPool(POOL))!;
    if (pool.activeInventoryRevision === pool.desiredInventoryRevision) return;
    expect((await rebalance.generateAndRebalance(POOL, pool.desiredInventoryRevision, 600_000)).outcome).toBe('ready');
  }
  throw new Error('inventory did not settle');
}

const day = (date: string) => repository.listBuckets(POOL, date.slice(0, 7), date, date);

function requirements(options: { minutes?: number; visits?: number; workers?: number; days?: string[]; offeringId?: string } = {}) {
  return buildRequirements({
    packageId: options.offeringId ?? 'offering-1',
    visitWindow: { ...buildRequirements().visitWindow, preferredDays: options.days ?? ['MON'] },
    services: [
      {
        serviceId: 'exterior-wash',
        name: 'Exterior wash',
        categoryId: 'car-wash',
        visitsPerPeriod: options.visits ?? 4,
        durationMinutes: options.minutes ?? 10,
        ...(options.workers ? { requiredWorkers: options.workers } : {}),
      },
    ],
  });
}

async function hold(planId: string, needs = requirements(), offeringId = 'offering-1', communityId = 'community-1') {
  const planning = new AllocationPlanningService(repository, new FakeCatalog(needs), config, clock, planIds);
  const manifest = await planning.prepare({
    planId,
    customerId: `customer-${planId}`,
    communityId,
    offeringId,
    vehicleType: 'sedan',
    visitWindowId: 'morning',
    planningStartDate: MONDAY,
    autoRenew: false,
    idempotencyKey: `prepare-${planId}`,
  });
  return reservations.hold({
    manifestId: manifest.manifestId,
    manifestChecksum: manifest.checksum,
    planId,
    customerId: `customer-${planId}`,
    paymentAttemptId: `pay-${planId}`,
    paymentAssociation: 'none',
    idempotencyKey: `hold-${planId}`,
  });
}

async function buy(planId: string, needs = requirements(), offeringId = 'offering-1') {
  const held = await hold(planId, needs, offeringId);
  await reservations.confirm({
    reservationId: held.reservationId,
    paymentAttemptId: held.paymentAttemptId,
    confirmationReference: `order-${planId}`,
    paidBillingCycles: [1],
    idempotencyKey: `confirm-${planId}`,
  });
  return held;
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CapacityReservationError) return error.reservationCode;
    throw error;
  }
  return 'accepted';
}

/** Buys until the engine refuses; returns how many plans were accepted. */
async function sellOut(needs = requirements(), offeringId = 'offering-1', limit = 60): Promise<number> {
  for (let count = 0; count < limit; count += 1) {
    const outcome = await code(hold(`${offeringId}-${count}`, needs, offeringId));
    if (outcome !== 'accepted') return count;
  }
  return limit;
}

async function usage(date: string) {
  return Object.fromEntries((await repository.listCommercialUsage(POOL, date.slice(0, 7), date, date)).map((row) => [row.commitmentId, row.usedVisits]));
}

async function expectNoDrift() {
  expect((await audit.auditPool({ capacityPoolId: POOL, fromDate: TODAY, toDate: '2027-02-04' })).drift).toEqual([]);
}

describe('workforce-based inventory', () => {
  it('gives each member an own lane: 3 x 180 minutes at 80% is 432 pooled and 42 executable 10-minute visits', async () => {
    await publish(teamSupply());
    const lanes = await day(MONDAY);
    expect(lanes.map((lane) => [lane.crewId, lane.laneId, lane.productiveMinutes, lane.sellableMinutes])).toEqual([
      [TEAM, 'staff-1', 180, 144],
      [TEAM, 'staff-2', 180, 144],
      [TEAM, 'staff-3', 180, 144],
    ]);
    expect(await sellOut()).toBe(42);
    expect((await day(MONDAY)).map((lane) => lane.heldMinutes)).toEqual([140, 140, 140]);
    await expectNoDrift();
  });

  // The fixture is a payload that Vendor really wrote when a workforce proposal was accepted.
  it('sells what Vendor accepted: the event becomes lanes per person and stops at the package limit', async () => {
    const supply = supplyFromEventPayload(VendorCommitmentEventPayloadSchema.parse(vendorEvent));
    expect((await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: 'vendor-event' })).outcome).toBe('applied');
    const pool = (await repository.getPool(supply.capacityPoolId))!;
    expect((await rebalance.generateAndRebalance(pool.capacityPoolId, pool.desiredInventoryRevision, 600_000)).outcome).toBe('ready');

    const date = '2027-01-04';
    const lanes = () => repository.listBuckets(supply.capacityPoolId, '2027-01', date, date);
    expect((await lanes()).map((lane) => [lane.crewId, lane.laneId, lane.sellableMinutes])).toEqual(
      ['s1', 's2', 's3'].map((laneId) => [vendorEvent.workforce.teamId, laneId, 144]),
    );

    const base = requirements({ offeringId: 'pkg-a' });
    const needs = {
      ...base,
      visitWindow: { ...base.visitWindow, startTime: '06:00', endTime: '09:00' },
      sales: { ...base.sales, communityId: 'c1', vendorId: 'v1', fulfilmentVendorIds: ['v1'] },
    };
    const buyer = (planId: string) => hold(planId, needs, 'pkg-a', 'c1');
    for (let count = 0; count < 20; count += 1) await buyer(`plan-${count}`);
    expect(await code(buyer('plan-20'))).not.toBe('accepted');
    expect((await lanes()).reduce((sum, lane) => sum + lane.heldMinutes, 0)).toBe(200);
  });

  it('reports the same executable number for package availability when every Monday is used', async () => {
    await publish(teamSupply());
    const service = new PackageAvailabilityService(
      new PackageAvailabilityRepository(),
      { ...config, availabilityEvaluationLimit: 100, availabilityMaxPlannerRuns: 200 },
      clock,
    );
    const result = await service.evaluate(requirements({ visits: 5 }), MONDAY, false, Number.MAX_SAFE_INTEGER);
    expect(result).toMatchObject({ status: 'available', availableSubscriptions: 42, countClassification: 'exact' });
  });

  it('follows membership dates, member working days and hours without an end date', async () => {
    await publish(
      teamSupply([
        member('staff-1', { effectiveTo: '2027-01-10' }),
        member('staff-2', { effectiveFrom: '2027-01-11' }),
        member('staff-3', { workingDays: ['TUESDAY'], workingIntervals: [{ startTime: '10:00', endTime: '18:00' }] }),
      ]),
    );
    const plan = async (date: string) => (await day(date)).filter((lane) => !lane.retired).map((lane) => `${lane.laneId}:${lane.sellableMinutes}`);
    expect(await plan('2027-01-04')).toEqual(['staff-1:144']);
    expect(await plan('2027-01-05')).toEqual(['staff-1:144', 'staff-3:96']);
    expect(await plan('2027-01-11')).toEqual(['staff-2:144']);
    expect((await repository.getPool(POOL))!.coverageThrough! > '2027-02-04').toBe(true);
  });

  it('takes both workers of a two-person visit from the same team and pairs lanes consistently', async () => {
    await publish(teamSupply([...THREE, member('staff-4')]));
    const needs = requirements({ minutes: 60, workers: 2 });
    const first = await hold('pair', needs);
    const allocations = await reservations.listAllocations(first.reservationId);
    expect(allocations).toHaveLength(8);
    for (const ordinal of new Set(allocations.map((item) => item.ordinal))) {
      const parts = allocations.filter((item) => item.ordinal === ordinal);
      expect(parts.map((item) => item.crewMinutes)).toEqual([60, 60]);
      expect(new Set(parts.map((item) => item.blockId)).size).toBe(2);
      expect(new Set(parts.map((item) => item.date)).size).toBe(1);
    }
    // 4 members form 2 pairs, each pair fits floor(144 / 60) = 2 visits.
    expect(await sellOut(needs)).toBe(3);
    await expectNoDrift();
  });

  it('refuses a visit that needs more workers than the team has', async () => {
    await publish(teamSupply([member('staff-1')]));
    expect(await code(hold('pair', requirements({ workers: 2 })))).toBe(CAPACITY_ERROR.CAPACITY_UNAVAILABLE);
  });
});

describe('shared team capacity across packages', () => {
  const second = (overrides: Parameters<typeof teamSupply>[1] = {}) =>
    teamSupply(THREE, { commitmentId: 'commitment-2', primaryOfferingId: 'offering-2', supportedOfferingIds: ['offering-2'], ...overrides });

  it('counts the members once when two packages use the same window', async () => {
    await publish(teamSupply());
    await publish(second());
    const lanes = await day(MONDAY);
    expect(lanes.reduce((sum, lane) => sum + lane.sellableMinutes, 0)).toBe(432);
    expect(lanes.every((lane) => lane.supportedOfferingIds.length === 2 && lane.commitmentIds?.length === 2)).toBe(true);

    for (let index = 0; index < 20; index += 1) await hold(`first-${index}`);
    expect(await sellOut(requirements({ offeringId: 'offering-2' }), 'offering-2')).toBe(22);
  });

  it('does not duplicate supply when the windows only overlap partly', async () => {
    await publish(teamSupply());
    await publish(second({ workingIntervals: [{ startTime: '10:00', endTime: '13:00' }] }));
    const lanes = (await day(MONDAY)).filter((lane) => lane.laneId === 'staff-1' && !lane.retired);
    expect(lanes.map((lane) => [lane.localStartTime, lane.localEndTime, lane.supportedOfferingIds])).toEqual([
      ['09:00', '10:00', ['offering-1']],
      ['10:00', '12:00', ['offering-1', 'offering-2']],
      ['12:00', '13:00', ['offering-2']],
    ]);
    // One member works 240 minutes, not 360.
    expect(lanes.reduce((sum, lane) => sum + lane.productiveMinutes, 0)).toBe(240);
    expect(lanes.reduce((sum, lane) => sum + lane.sellableMinutes, 0)).toBe(192);
  });

  it('applies each package limit separately while both share the minutes', async () => {
    await publish(teamSupply(THREE, { maxVisitsPerDay: 5 }));
    await publish(second({ maxVisitsPerDay: 7 }));
    expect(await sellOut()).toBe(5);
    expect(await sellOut(requirements({ offeringId: 'offering-2' }), 'offering-2')).toBe(7);
    expect(await usage(MONDAY)).toEqual({ 'commitment-1': 5, 'commitment-2': 7 });
  });

  it('returns commercial room when a hold is released', async () => {
    await publish(teamSupply(THREE, { maxVisitsPerDay: 1 }));
    const held = await hold('only');
    expect(await code(hold('refused'))).toBe(CAPACITY_ERROR.CAPACITY_UNAVAILABLE);
    await reservations.release({
      reservationId: held.reservationId,
      paymentAttemptId: held.paymentAttemptId,
      reason: 'paymentFailed',
      idempotencyKey: 'release-only',
    } as never);
    expect(await usage(MONDAY)).toEqual({ 'commitment-1': 0 });
    expect(await code(hold('next'))).toBe('accepted');
  });

  it('counts a moved visit on its new date', async () => {
    await publish(teamSupply(THREE, { maxVisitsPerDay: 1 }));
    await publish(
      buildSupply({
        commitmentId: 'commitment-crew',
        crewIds: ['crew-unit'],
        primaryOfferingId: 'offering-1',
        supportedOfferingIds: ['offering-1'],
      }),
    );
    const bought = await buy('mover');
    const first = (await reservations.listAllocations(bought.reservationId)).find((item) => item.date === MONDAY)!;
    if (first.crewId === TEAM) {
      await transfers.transfer({ reservationId: bought.reservationId, ordinal: first.ordinal, transferId: 't-1', targetCrewId: TEAM, targetDate: '2027-01-05', reason: 'customer request' });
      expect(await usage(MONDAY)).toEqual({ 'commitment-1': 0 });
      expect(await usage('2027-01-05')).toEqual({ 'commitment-1': 1 });
    } else {
      await transfers.transfer({ reservationId: bought.reservationId, ordinal: first.ordinal, transferId: 't-1', targetCrewId: TEAM, reason: 'crew leave' });
      expect(await usage(MONDAY)).toEqual({ 'commitment-1': 1 });
    }
    await expectNoDrift();
  });
});

describe('concurrent sales', () => {
  it('never sells the last minutes or the last commercial place twice', async () => {
    await publish(teamSupply([member('staff-1')], { maxVisitsPerDay: 3 }));
    const outcomes = await Promise.all(Array.from({ length: 8 }, (_, index) => code(hold(`race-${index}`))));
    // Losers may be told to retry; retry them until each has a final answer.
    for (let index = 0; index < outcomes.length; index += 1) {
      if (outcomes[index] !== 'accepted') outcomes[index] = await code(hold(`retry-${index}`));
    }
    expect(outcomes.filter((outcome) => outcome === 'accepted')).toHaveLength(3);
    expect(await usage(MONDAY)).toEqual({ 'commitment-1': 3 });
    expect((await day(MONDAY))[0].heldMinutes).toBe(30);
    await expectNoDrift();
  });
});

describe('workforce changes after sales', () => {
  it('moves paid visits of a leaving member to colleagues and keeps selling', async () => {
    await publish(teamSupply());
    for (let index = 0; index < 6; index += 1) await buy(`plan-${index}`);
    await publish(teamSupply([member('staff-2'), member('staff-3')], { commitmentVersion: 2 }));

    const lanes = (await day(MONDAY)).filter((lane) => !lane.retired);
    expect(lanes.map((lane) => lane.laneId)).toEqual(['staff-2', 'staff-3']);
    expect(lanes.reduce((sum, lane) => sum + lane.soldMinutes, 0)).toBe(60);
    expect(lanes.every((lane) => lane.blockReasons.length === 0)).toBe(true);
    expect(shortfalls).toEqual([]);
    expect(await sellOut()).toBe(22);
    await expectNoDrift();
  });

  it('keeps every paid visit, blocks sales and reports the shortage when the team is too small', async () => {
    await publish(teamSupply());
    const bought = [];
    for (let index = 0; index < 20; index += 1) bought.push(await buy(`plan-${index}`));
    await publish(teamSupply([member('staff-3')], { commitmentVersion: 2 }));

    const sold = (await day(MONDAY)).reduce((sum, lane) => sum + lane.soldMinutes, 0);
    expect(sold).toBe(200);
    for (const plan of bought) {
      expect((await reservations.listAllocations(plan.reservationId)).every((item) => item.status === 'confirmed')).toBe(true);
    }
    expect(await code(hold('late'))).toBe(CAPACITY_ERROR.CAPACITY_UNAVAILABLE);

    const monday = shortfalls.filter((item) => item.date === MONDAY);
    expect(monday).toEqual([
      expect.objectContaining({ teamId: TEAM, vendorId: 'vendor-1', communityId: 'community-1', shortfallMinutes: 60, affectedVisits: 6 }),
    ]);
    const conflicts = (await repository.listPoolConflicts(POOL, 100)).items.filter((item) => item.kind === CONFLICT_KIND.CAPACITY_SHORTFALL);
    expect(conflicts.length).toBe(4);
    await expectNoDrift();

    // Repeating the generation does not announce the same shortage again.
    const announced = shortfalls.length;
    await generation.requestGeneration(POOL, 'horizonExtension');
    await settle();
    expect(shortfalls).toHaveLength(announced);

    // A replacement member resolves the shortage and reopens sales.
    await publish(teamSupply([member('staff-3'), member('staff-9')], { commitmentVersion: 3 }));
    const after = (await repository.listPoolConflicts(POOL, 100)).items.filter((item) => item.kind === CONFLICT_KIND.CAPACITY_SHORTFALL);
    expect(after.every((item) => item.status === CONFLICT_STATUS.RESOLVED)).toBe(true);
    expect(await code(hold('reopened'))).toBe('accepted');
    await expectNoDrift();
  });

  it('retries the shortage event when the bus was unavailable', async () => {
    await publish(teamSupply([member('staff-1')]));
    await buy('plan-1');
    publishFails = true;
    await publish(teamSupply([member('staff-1', { effectiveTo: '2027-01-03' })], { commitmentVersion: 2 }));
    expect(shortfalls).toEqual([]);
    publishFails = false;
    await generation.requestGeneration(POOL, 'horizonExtension');
    await settle();
    expect(shortfalls.map((item) => item.date)).toContain(MONDAY);
  });

  it('removes a member on declared leave for that date only', async () => {
    await publish(teamSupply());
    for (let index = 0; index < 3; index += 1) await buy(`plan-${index}`);
    absences.push({ vendorId: 'vendor-1', staffId: 'staff-1', date: '2027-01-11', status: 'unavailable' });
    await generation.requestGeneration(POOL, 'staffAvailabilityChanged');
    await settle();
    const active = async (date: string) => (await day(date)).filter((lane) => !lane.retired).map((lane) => lane.laneId);
    expect(await active('2027-01-11')).toEqual(['staff-2', 'staff-3']);
    expect(await active('2027-01-18')).toEqual(['staff-1', 'staff-2', 'staff-3']);
    expect((await day('2027-01-11')).filter((lane) => lane.retired).every((lane) => lane.soldMinutes === 0)).toBe(true);
    expect(shortfalls).toEqual([]);
    await expectNoDrift();
  });

  it('replaces one worker of a two-person visit without using the same colleague twice', async () => {
    await publish(teamSupply());
    const bought = await buy('pair', requirements({ minutes: 60, workers: 2 }));
    await publish(teamSupply([member('staff-2'), member('staff-3')], { commitmentVersion: 2 }));
    const allocations = await reservations.listAllocations(bought.reservationId);
    for (const ordinal of new Set(allocations.map((item) => item.ordinal))) {
      expect(allocations.filter((item) => item.ordinal === ordinal).map((item) => item.blockId.split('~')[1]).sort()).toEqual(['staff-2', 'staff-3']);
    }
    expect(shortfalls).toEqual([]);
    await expectNoDrift();
  });
});

describe('capacity overview', () => {
  const overview = () => new CapacityOverviewService(repository, config, () => clock.now());

  it('shows shared minutes once with the figures of each commitment', async () => {
    await publish(teamSupply(THREE, { maxVisitsPerDay: 20 }));
    await publish(teamSupply(THREE, { commitmentId: 'commitment-2', primaryOfferingId: 'offering-2', supportedOfferingIds: ['offering-2'], maxVisitsPerDay: 10 }));
    await buy('plan-1');
    const view = await overview().getOverview({ vendorId: 'vendor-1', fromDate: MONDAY, toDate: MONDAY });
    const minutes = { productiveMinutes: 540, bufferMinutes: 108, sellableMinutes: 432, soldMinutes: 10, availableMinutes: 422, blockedMinutes: 0, deficitMinutes: 0 };
    expect(view.totals).toMatchObject({ ...minutes, utilizationPercent: 2.3 });
    expect(view.dates).toEqual([expect.objectContaining({ date: MONDAY, state: 'supplied', workers: 3, ...minutes })]);
    expect(view.pools).toHaveLength(1);
    expect(view.pools[0]).toMatchObject({ workforceBased: true, teamIds: [TEAM], openShortages: 0, openConflicts: 0 });
    expect(view.pools[0].commitments).toEqual([
      expect.objectContaining({ offeringIds: ['offering-1'], effectiveTo: null, maxVisitsPerDay: 20, usedVisits: 1 }),
      expect.objectContaining({ commitmentId: 'commitment-2', offeringIds: ['offering-2'], maxVisitsPerDay: 10, usedVisits: 0 }),
    ]);
    const byCommunity = await overview().getOverview({ communityId: 'community-1', fromDate: MONDAY, toDate: MONDAY });
    expect(byCommunity.totals).toEqual(view.totals);
    expect((await overview().getOverview({ vendorId: 'other', fromDate: MONDAY, toDate: MONDAY })).pools).toEqual([]);
  });

  it('lists members per day and the shortage after the team became too small', async () => {
    await publish(teamSupply([member('staff-1'), member('staff-2')]));
    for (let index = 0; index < 20; index += 1) await buy(`plan-${index}`);
    await publish(teamSupply([member('staff-2')], { commitmentVersion: 2 }));
    const { dates } = await overview().getCalendar({ capacityPoolId: POOL, fromDate: MONDAY, toDate: '2027-01-05' });
    expect(dates.map((item) => [item.date, item.workers])).toEqual([[MONDAY, 1], ['2027-01-05', 1]]);
    expect(dates[1].slots).toEqual([expect.objectContaining({ teamId: TEAM, workerId: 'staff-2', startTime: '09:00', endTime: '12:00', sellableMinutes: 144 })]);
    expect(dates[0].deficitMinutes).toBeGreaterThan(0);
    const issues = await overview().listIssues({ vendorId: 'vendor-1', kind: CONFLICT_KIND.CAPACITY_SHORTFALL });
    expect(issues.items.length).toBeGreaterThan(0);
    expect(issues.items[0]).toMatchObject({ vendorId: 'vendor-1', communityId: 'community-1', kind: CONFLICT_KIND.CAPACITY_SHORTFALL });
    expect((await overview().listIssues({})).items.map((item) => item.conflictId)).toEqual(expect.arrayContaining(issues.items.map((item) => item.conflictId)));
    expect((await overview().getOverview({ vendorId: 'vendor-1', fromDate: MONDAY })).pools[0].openShortages).toBeGreaterThan(0);
  });

  it('refuses unknown pools, ranges and kinds', async () => {
    await expect(overview().getOverview({})).rejects.toThrow(/vendorId or communityId/);
    await expect(overview().getCalendar({ capacityPoolId: 'none' })).rejects.toThrow(/not found/);
    await expect(overview().getOverview({ communityId: 'c', fromDate: '2027-01-01', toDate: '2027-03-01' })).rejects.toThrow(/31 days/);
    await expect(overview().listIssues({ kind: 'x' })).rejects.toThrow(/kind/);
  });
});
