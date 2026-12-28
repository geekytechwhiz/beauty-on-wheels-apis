import '../testing/capacity-test-env.test-helper';

import type { CapacityInventoryConfig } from '../config';
import { SNAPSHOT_SOURCE } from '../domain/constants';
import { CapacityReservationError } from '../domain/reservation-errors';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { buildRequirements, FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationPlanningService } from './allocation-planning.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CapacityReservationService } from './capacity-reservation.service';
import { CommitmentIntakeService } from './commitment-intake.service';
import { RenewalCapacityService } from './renewal-capacity.service';
import { RenewalExtensionService } from './renewal-extension.service';
import { ReservationAuditService } from './reservation-audit.service';
import { ScheduleRevisionService } from './schedule-revision.service';

jest.setTimeout(120_000);

const store = createCapacityTestStore();
const POOL = 'pool-1';
const recurrence = { frequency: 'weekly' as const, interval: 1, visitsPerWeek: 2, entitlementPolicy: 'everyOccurrence' as const };
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }).toUpperCase();

let clock: FakeClock;
let config: CapacityInventoryConfig;
let repository: CapacityReservationRepository;
let generation: CapacityGenerationService;
let revision: ScheduleRevisionService;
let extension: RenewalExtensionService;
let renewals: RenewalCapacityService;
let reservations: CapacityReservationService;
let audit: ReservationAuditService;

beforeEach(async () => {
  await store.reset();
  clock = new FakeClock('2027-01-04T00:30:00.000Z');
  config = testConfig({ horizonMonths: 3, maxFutureStartDays: 7, reservationMode: 'nonProduction' });
  repository = new CapacityReservationRepository();
  generation = new CapacityGenerationService(repository, config, clock);
  revision = new ScheduleRevisionService(repository, config, clock);
  extension = new RenewalExtensionService(repository, config, clock, sequentialIds('ext'));
  renewals = new RenewalCapacityService(repository, config, clock);
  reservations = new CapacityReservationService(repository, config, clock, undefined, sequentialIds('rsv'));
  audit = new ReservationAuditService(repository, config, clock);
  const intake = new CommitmentIntakeService(repository, generation, config, clock);
  const result = await intake.ingest({ supply: buildSupply(), source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-1', correlationId: 'corr' });
  await generation.run(POOL, result.revision as number, 600_000);
});

afterAll(() => store.teardown());

async function buy(planId: string, preferredDays: string[], durationMinutes = 10): Promise<string> {
  const catalog = new FakeCatalog(buildRequirements({
    visitWindow: { visitWindowId: 'morning', label: 'Morning', allDay: false, startTime: '09:00', endTime: '13:00', preferredDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'] },
    services: [{ serviceId: 'exterior-wash', name: 'Exterior wash', categoryId: 'car-wash', visitsPerPeriod: 8, durationMinutes, recurrence }],
  }));
  const planning = new AllocationPlanningService(repository, catalog, config, clock, sequentialIds(`manifest-${planId}`));
  const manifest = await planning.prepare({
    planId, customerId: 'customer-1', communityId: 'community-1', offeringId: 'offering-1', vehicleType: 'sedan',
    visitWindowId: 'morning', planningStartDate: '2027-01-04', autoRenew: true, preferredDays, idempotencyKey: `prepare-${planId}`,
  });
  const held = await reservations.hold({
    manifestId: manifest.manifestId, manifestChecksum: manifest.checksum, planId, customerId: 'customer-1',
    paymentAttemptId: `attempt-${planId}`, paymentAssociation: 'checkout', idempotencyKey: `hold-${planId}`,
  });
  await reservations.confirm({
    reservationId: held.reservationId, paymentAttemptId: `attempt-${planId}`, confirmationReference: 'order-1',
    paidBillingCycles: [1], idempotencyKey: `confirm-${planId}`,
  });
  return held.reservationId;
}

const live = async (reservationId: string) =>
  (await reservations.listAllocations(reservationId)).filter((item) => item.status !== 'released');
const code = (promise: Promise<unknown>) =>
  promise.then(() => 'resolved', (error) => {
    if (error instanceof CapacityReservationError) return error.reservationCode;
    throw error;
  });

async function expectNoDrift(...reservationIds: string[]) {
  for (const [fromDate, toDate] of [['2027-01-04', '2027-02-28'], ['2027-03-01', '2027-04-30']]) {
    expect((await audit.auditPool({ capacityPoolId: POOL, fromDate, toDate })).drift).toEqual([]);
  }
  for (const id of reservationIds) expect(await audit.auditReservation(id)).toEqual([]);
}

describe(`schedule revision and plan release (${store.mode})`, () => {
  it('reserves each cycle by the rule the admin configured, on the days the customer chose', async () => {
    const id = await buy('plan-1', ['TUE', 'FRI']);
    const visits = await live(id);
    expect(new Set(visits.map((item) => weekday(item.date)))).toEqual(new Set(['TUE', 'FRI']));
    expect([1, 2, 3].map((cycle) => visits.filter((item) => item.billingCycle === cycle).length)).toEqual([9, 8, 9]);
    await expectNoDrift(id);
  });

  it('moves later cycles to new days, keeps the shared day untouched and leaves the paid cycle alone', async () => {
    const id = await buy('plan-1', ['TUE', 'FRI']);
    const before = await live(id);
    const request = { reservationId: id, fromBillingCycle: 2, preferredDays: ['TUE', 'THU'] };
    const result = await revision.revise(request);
    expect(result.billingCycles.map((item) => item.billingCycle)).toEqual([2, 3]);
    expect(result.blocked).toBeUndefined();

    const after = await live(id);
    expect(after.filter((item) => item.billingCycle === 1)).toEqual(before.filter((item) => item.billingCycle === 1));
    const later = after.filter((item) => item.billingCycle > 1);
    expect(new Set(later.map((item) => weekday(item.date)))).toEqual(new Set(['TUE', 'THU']));
    const tuesdays = (items: typeof before) => items.filter((item) => item.billingCycle > 1 && weekday(item.date) === 'TUE').map((item) => item.occurrenceId);
    expect(tuesdays(after)).toEqual(tuesdays(before));
    await expectNoDrift(id);

    expect(await revision.revise(request)).toEqual(result);
    expect(await live(id)).toEqual(after);
  });

  it('gives a wash that returns to an earlier day a new identity', async () => {
    const id = await buy('plan-1', ['TUE', 'FRI']);
    await revision.revise({ reservationId: id, fromBillingCycle: 2, preferredDays: ['TUE', 'THU'] });
    await revision.revise({ reservationId: id, fromBillingCycle: 2, preferredDays: ['TUE', 'FRI'] });
    const all = await reservations.listAllocations(id);
    expect(new Set(all.map((item) => item.occurrenceId)).size).toBe(all.length);
    await expectNoDrift(id);
  });

  it('changes nothing when the new days have no room', async () => {
    const id = await buy('plan-1', ['TUE', 'FRI'], 120);
    // One 09:00-13:00 crew: a second and third customer fill Thursday.
    await buy('plan-2', ['MON', 'THU'], 108);
    await buy('plan-3', ['WED', 'THU'], 108);
    const before = await live(id);
    expect(await code(revision.revise({ reservationId: id, fromBillingCycle: 2, preferredDays: ['TUE', 'THU'] }))).toBe('CAPACITY_UNAVAILABLE');
    expect(await live(id)).toEqual(before);
    await expectNoDrift(id);
  });

  it('later extensions follow the changed days', async () => {
    const id = await buy('plan-1', ['TUE', 'FRI']);
    await revision.revise({ reservationId: id, fromBillingCycle: 2, preferredDays: ['MON', 'THU'] });
    clock.set('2027-02-04T00:30:00.000Z');
    const job = await generation.requestGeneration(POOL, 'horizonExtension');
    await generation.run(POOL, job!.revision, 600_000);
    expect(await extension.extend({ reservationId: id })).toMatchObject({ billingCycleCount: 4 });
    expect(new Set((await live(id)).filter((item) => item.billingCycle === 4).map((item) => weekday(item.date)))).toEqual(new Set(['MON', 'THU']));
  });

  it('cancellation gives back paid and reserved visits from a date on, once, and stops renewals', async () => {
    const id = await buy('plan-1', ['TUE', 'FRI']);
    const today = (await live(id)).find((item) => item.date === '2027-01-08')!;
    const input = { reservationId: id, fromDate: '2027-01-08', keepOrdinals: [today.ordinal], idempotencyKey: 'cancel-1' };
    await renewals.releasePlan(input);
    expect((await live(id)).map((item) => item.date)).toEqual(['2027-01-05', '2027-01-08']);
    await expectNoDrift(id);

    const again = await renewals.releasePlan({ ...input, fromDate: '2027-01-05' });
    expect(again.releasedFromDate).toBe('2027-01-08');
    expect(await live(id)).toHaveLength(2);
    expect(await code(extension.extend({ reservationId: id }))).toBe('RENEWAL_CYCLE_RELEASED');
    expect(await code(renewals.confirmCycle({ reservationId: id, billingCycle: 2, confirmationReference: 'x', idempotencyKey: 'r' }))).toBe('RENEWAL_CYCLE_RELEASED');
  });
});
