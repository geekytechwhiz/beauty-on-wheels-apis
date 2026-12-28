import '../testing/capacity-test-env.test-helper';

import { INTAKE_OUTCOME, CommitmentIntakeService } from './commitment-intake.service';
import { AllocationPlanningService } from './allocation-planning.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { SNAPSHOT_SOURCE } from '../domain/constants';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';

jest.setTimeout(120_000);

const store = createCapacityTestStore();
let repository: CapacityReservationRepository;
let planning: AllocationPlanningService;
let catalog: FakeCatalog;

const base = {
  communityId: 'community-1', offeringId: 'offering-1', vehicleType: 'sedan', visitWindowId: 'morning', planningStartDate: '2027-01-04', autoRenew: false,
};
const plan = { ...base, planId: 'plan-q', customerId: 'customer-1', idempotencyKey: 'prepare-q' };

beforeEach(async () => {
  await store.reset();
  const clock = new FakeClock('2027-01-04T00:30:00.000Z');
  const config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7, reservationMode: 'nonProduction' });
  repository = new CapacityReservationRepository();
  const generation = new CapacityGenerationService(repository, config, clock);
  const intake = new CommitmentIntakeService(repository, generation, config, clock);
  catalog = new FakeCatalog();
  planning = new AllocationPlanningService(repository, catalog, config, clock, sequentialIds('manifest'));
  const supply = buildSupply();
  const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-q', correlationId: 'corr' });
  expect(result.outcome).toBe(INTAKE_OUTCOME.APPLIED);
  expect((await generation.run(supply.capacityPoolId, result.revision as number, 600_000)).outcome).toBe('ready');
});

afterAll(() => store.teardown());

describe('quoteCapacityAllocation', () => {
  it('returns the dates checkout would plan and writes nothing', async () => {
    const write = jest.spyOn(repository, 'transact');
    const createManifest = jest.spyOn(repository, 'createManifest');
    const quote = await planning.quote(base);
    expect(write).not.toHaveBeenCalled();
    expect(createManifest).not.toHaveBeenCalled();
    const { lines } = await planning.getManifest((await planning.prepare(plan)).manifestId);
    expect(quote.occurrences.map((entry) => entry.serviceDate)).toEqual(lines.map((line) => line.serviceDate));
    expect(quote.totalServiceOccurrences).toBe(4);
    expect(JSON.stringify(quote)).not.toMatch(/crew|vendor|pool/i);
  });

  it('EG-R06, R07 keeps every visit on the chosen day in quote and checkout', async () => {
    const quote = await planning.quote({ ...base, preferredDays: ['WEDNESDAY'] });
    const manifest = await planning.prepare({ ...plan, preferredDays: ['WED'] });
    const { lines } = await planning.getManifest(manifest.manifestId);
    // Five Wednesdays fall in this cycle; the package still gives exactly four visits.
    expect(new Set(quote.occurrences.map((entry) => entry.serviceDate)).size).toBe(4);
    expect(quote.occurrences.every((entry) => new Date(`${entry.serviceDate}T00:00:00Z`).getUTCDay() === 3)).toBe(true);
    expect(lines.map((line) => line.serviceDate)).toEqual(quote.occurrences.map((entry) => entry.serviceDate));
    expect(manifest.visitWindow.preferredDays).toEqual(['WED']);
  });

  it('refuses a day the window does not offer and unknown day names', async () => {
    await expect(planning.quote({ ...base, preferredDays: ['SUN'] })).rejects.toMatchObject({ reservationCode: 'VISIT_WINDOW_NOT_SUPPORTED' });
    await expect(planning.quote({ ...base, preferredDays: ['MONDAYS'] })).rejects.toMatchObject({ reservationCode: 'VISIT_WINDOW_NOT_SUPPORTED' });
    await expect(planning.quote({ ...base, preferredDays: [] })).rejects.toMatchObject({ reservationCode: 'VALIDATION_ERROR' });
  });

  it('treats a changed day under the same idempotency key as a different request', async () => {
    await planning.prepare({ ...plan, preferredDays: ['WED'] });
    await expect(planning.prepare({ ...plan, preferredDays: ['FRI'] })).rejects.toMatchObject({ reservationCode: 'IDEMPOTENCY_CONFLICT' });
  });
});
