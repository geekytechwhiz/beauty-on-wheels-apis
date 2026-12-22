import '../testing/capacity-test-env.test-helper';

import { SNAPSHOT_SOURCE } from '../domain/constants';
import { PACKAGE_AVAILABILITY_LIMITS } from '../domain/package-availability';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { PackageAvailabilityRepository } from '../repositories/package-availability.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { buildRequirements, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { CapacityGenerationService } from './capacity-generation.service';
import { CommitmentIntakeService } from './commitment-intake.service';
import { PackageAvailabilityService } from './package-availability.service';

jest.setTimeout(300_000);

const store = createCapacityTestStore();

afterAll(async () => {
  await store.teardown();
});

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/**
 * Local measurement only (in-memory fake or DynamoDB Local on this machine). It
 * bounds algorithmic cost; it is not evidence of Lambda or production latency.
 */
it(`P5-T70 local performance: a full 25-profile listing on ${store.mode}`, async () => {
  await store.reset();
  const clock = new FakeClock('2027-01-04T00:30:00.000Z');
  const config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7 });
  const repository = new CapacityReservationRepository();
  const generation = new CapacityGenerationService(repository, config, clock);
  const intake = new CommitmentIntakeService(repository, generation, config, clock);
  const crews = Array.from({ length: 4 }, (_, index) => `crew-${index}`);
  const ingested = await intake.ingest({ supply: buildSupply({ crewIds: crews }), source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-1' });
  expect((await generation.run('pool-1', ingested.revision as number, 600_000)).outcome).toBe('ready');

  const service = new PackageAvailabilityService(
    new PackageAvailabilityRepository(),
    { ...config, availabilityMaxOnDemandEvaluations: PACKAGE_AVAILABILITY_LIMITS.MAX_PROFILES_PER_REQUEST, availabilityRequestBudgetMs: 25_000, availabilityEvaluationBudgetMs: 5_000 },
    clock,
    { now: () => performance.now() },
    sequentialIds('lease'),
  );
  const profiles = Array.from({ length: PACKAGE_AVAILABILITY_LIMITS.MAX_PROFILES_PER_REQUEST }, (_, index) =>
    buildRequirements({
      packageId: 'offering-1',
      packageRevision: index + 1,
      services: [{ serviceId: 'exterior-wash', name: 'Wash', categoryId: 'car-wash', visitsPerPeriod: 1 + (index % 4), durationMinutes: 30 + 15 * (index % 3) }],
    }),
  );
  const request = { communityId: 'community-1', autoRenew: false, profiles };

  const coldStart = performance.now();
  const cold = await service.getPackageAvailability(request);
  const coldMs = performance.now() - coldStart;
  expect(cold.results.every((result) => result.source === 'onDemand')).toBe(true);

  const warm: number[] = [];
  for (let run = 0; run < 20; run += 1) {
    const started = performance.now();
    const response = await service.getPackageAvailability(request);
    warm.push(performance.now() - started);
    expect(response.results.every((result) => result.source === 'projection')).toBe(true);
  }
  const summary = {
    mode: store.mode,
    profiles: profiles.length,
    crews: crews.length,
    coldMs: Math.round(coldMs),
    coldPerProfileMs: Math.round(coldMs / profiles.length),
    warmP50Ms: Math.round(percentile(warm, 50)),
    warmP95Ms: Math.round(percentile(warm, 95)),
    counts: cold.results.map((result) => `${result.availableSubscriptions ?? '-'}:${result.countClassification}`),
  };
  // eslint-disable-next-line no-console, mvrx/enforce-platform-logger -- surfaces the local measurement in test output
  console.info(`PHASE5_PERF ${JSON.stringify(summary)}`);
  // Generous local guard rails: a projection hit must stay far cheaper than evaluation.
  expect(summary.warmP95Ms).toBeLessThan(2_000);
});
