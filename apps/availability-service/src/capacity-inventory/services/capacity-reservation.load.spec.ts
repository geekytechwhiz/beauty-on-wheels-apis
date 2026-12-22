import '../testing/capacity-test-env.test-helper';

import { createLogger } from '@api-hub/observability';

import { SNAPSHOT_SOURCE } from '../domain/constants';
import { PAYMENT_DISPOSITION } from '../domain/reservation-constants';
import { CapacityReservationError } from '../domain/reservation-errors';
import { CapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import { FakeCatalog, sequentialIds } from '../testing/reservation-fixtures.test-helper';
import { buildSupply, FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { AllocationPlanningService } from './allocation-planning.service';
import { CapacityGenerationService } from './capacity-generation.service';
import { CapacityReservationService } from './capacity-reservation.service';
import { CommitmentIntakeService } from './commitment-intake.service';
import { ReservationAuditService } from './reservation-audit.service';

jest.setTimeout(300_000);

const logger = createLogger({ service: 'availability-capacity-load-test' });

const store = createCapacityTestStore();
const POOL = 'pool-1';

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function timed<T>(samples: number[], work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    samples.push(performance.now() - started);
  }
}

describe(`capacity reservation contention (${store.mode})`, () => {
  const clock = new FakeClock('2027-01-04T00:30:00.000Z');
  const config = testConfig({ horizonMonths: 2, maxFutureStartDays: 7, reservationMode: 'nonProduction' });
  let repository: CapacityReservationRepository;
  let planning: AllocationPlanningService;
  let reservations: CapacityReservationService;
  let audit: ReservationAuditService;

  beforeAll(async () => {
    await store.reset();
    repository = new CapacityReservationRepository();
    const generation = new CapacityGenerationService(repository, config, clock);
    const intake = new CommitmentIntakeService(repository, generation, config, clock);
    const supply = buildSupply();
    const result = await intake.ingest({ supply, source: SNAPSHOT_SOURCE.EVENT, eventId: 'evt-1', correlationId: 'corr' });
    await generation.run(POOL, result.revision as number, 600_000);
    planning = new AllocationPlanningService(repository, new FakeCatalog(), config, clock, sequentialIds('manifest'));
    reservations = new CapacityReservationService(
      repository,
      config,
      clock,
      { getDisposition: async () => PAYMENT_DISPOSITION.UNKNOWN },
      sequentialIds('rsv'),
    );
    audit = new ReservationAuditService(repository, config, clock);
  });

  afterAll(async () => {
    await store.teardown();
  });

  async function assertInvariants() {
    for (const month of ['2027-01', '2027-02']) {
      for (const bucket of await repository.listBuckets(POOL, month, '2027-01-01', '2027-02-28')) {
        expect(bucket.availableMinutes).toBeGreaterThanOrEqual(0);
        expect(bucket.heldMinutes + bucket.soldMinutes).toBeLessThanOrEqual(bucket.sellableMinutes);
      }
    }
    const january = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-01-01', toDate: '2027-01-31' });
    const february = await audit.auditPool({ capacityPoolId: POOL, fromDate: '2027-02-01', toDate: '2027-02-28' });
    expect([...january.drift, ...february.drift]).toEqual([]);
  }

  it('P3-T60 twelve simultaneous holds on identical manifests never oversell a bucket', async () => {
    const manifests = [];
    for (let index = 0; index < 12; index += 1) {
      manifests.push(
        await planning.prepare({
          planId: `plan-${index}`,
          customerId: `customer-${index}`,
          communityId: 'community-1',
          offeringId: 'offering-1',
          vehicleType: 'sedan',
          visitWindowId: 'morning',
          planningStartDate: '2027-01-04',
          autoRenew: false,
          idempotencyKey: `prepare-${index}`,
        }),
      );
    }
    // Every manifest was prepared against the same empty inventory, so all target the same buckets.
    const latencies: number[] = [];
    const results = await Promise.allSettled(
      manifests.map((manifest) =>
        timed(latencies, () =>
          reservations.hold({
            manifestId: manifest.manifestId,
            manifestChecksum: manifest.checksum,
            planId: manifest.planId,
            customerId: manifest.customerId,
            paymentAttemptId: `pay-${manifest.planId}`,
            paymentAssociation: 'none',
            idempotencyKey: `hold-${manifest.planId}`,
          }),
        ),
      ),
    );
    const winners = results.filter((result) => result.status === 'fulfilled');
    const losers = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    // 216 sellable minutes per morning bucket fit four 45-minute visits.
    expect(winners).toHaveLength(4);
    for (const loser of losers) {
      expect(loser.reason).toBeInstanceOf(CapacityReservationError);
      expect((loser.reason as CapacityReservationError).reservationCode).toBe('CAPACITY_UNAVAILABLE');
    }
    await assertInvariants();
    logger.info({
      event: 'capacity_load_concurrent_holds',
      store: store.mode,
      holds: 12,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      maxMs: Math.max(...latencies),
    });
  });

  it('P3-T61 customers who lose a race re-plan onto remaining capacity until the pool is genuinely full', async () => {
    const latencies: number[] = [];
    let held = 0;
    let exhausted = 0;
    for (let index = 100; index < 140; index += 1) {
      try {
        const manifest = await timed(latencies, () =>
          planning.prepare({
            planId: `plan-${index}`,
            customerId: `customer-${index}`,
            communityId: 'community-1',
            offeringId: 'offering-1',
            vehicleType: 'sedan',
            visitWindowId: 'morning',
            planningStartDate: '2027-01-04',
            autoRenew: false,
            idempotencyKey: `prepare-${index}`,
          }),
        );
        await timed(latencies, () =>
          reservations.hold({
            manifestId: manifest.manifestId,
            manifestChecksum: manifest.checksum,
            planId: manifest.planId,
            customerId: manifest.customerId,
            paymentAttemptId: `pay-${manifest.planId}`,
            paymentAssociation: 'none',
            idempotencyKey: `hold-${manifest.planId}`,
          }),
        );
        held += 1;
      } catch (error) {
        expect(error).toBeInstanceOf(CapacityReservationError);
        expect(['CAPACITY_UNAVAILABLE', 'RECURRENCE_INFEASIBLE', 'ALLOCATION_SEARCH_EXHAUSTED']).toContain(
          (error as CapacityReservationError).reservationCode,
        );
        exhausted += 1;
      }
    }
    expect(held).toBeGreaterThan(0);
    expect(held + exhausted).toBe(40);
    // Rejections must be genuine: fewer than four distinct MON/WED/FRI dates in the cycle can still take a visit.
    const openDates = new Set<string>();
    for (const month of ['2027-01', '2027-02']) {
      for (const bucket of await repository.listBuckets(POOL, month, '2027-01-04', '2027-02-03')) {
        const weekday = new Date(`${bucket.date}T00:00:00Z`).getUTCDay();
        if (bucket.blockId === '0900-1300' && [1, 3, 5].includes(weekday) && bucket.availableMinutes >= 45) openDates.add(bucket.date);
      }
    }
    expect(openDates.size).toBeLessThan(4);
    await assertInvariants();
    logger.info({
      event: 'capacity_load_sequential_holds',
      store: store.mode,
      held,
      rejected: exhausted,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
    });
  });
});
