import type { CommitmentWorkforce, VendorCommitmentSupply } from '@api-hub/event-platform';
import { BaseError } from '@api-hub/utils';

import type { CapacityReservationGateway } from '../integrations/capacity-reservation.client';

/**
 * The Availability service itself behind Booking's gateway, in one process on DynamoDB Local.
 * Requests and answers pass through JSON and errors become structured rejections, as over Lambda.
 * Only Catalog's answer is supplied by the test.
 */
export async function createRealAvailability(clock: { now: () => Date }, services: () => Array<Record<string, unknown>>) {
  const base = '../../../availability-service/src/capacity-inventory';
  const [config, inventory, intakeModule, generationModule, planningModule, reservationModule, renewalModule, extensionModule, revisionModule, transferModule, auditModule, supplyFixtures, reservationFixtures, overviewModule, workersModule] =
    await Promise.all([
      import(`${base}/config`),
      import(`${base}/repositories/capacity-reservation.repository`),
      import(`${base}/services/commitment-intake.service`),
      import(`${base}/services/capacity-generation.service`),
      import(`${base}/services/allocation-planning.service`),
      import(`${base}/services/capacity-reservation.service`),
      import(`${base}/services/renewal-capacity.service`),
      import(`${base}/services/renewal-extension.service`),
      import(`${base}/services/schedule-revision.service`),
      import(`${base}/services/allocation-transfer.service`),
      import(`${base}/services/reservation-audit.service`),
      import(`${base}/testing/supply-fixtures.test-helper`),
      import(`${base}/testing/reservation-fixtures.test-helper`),
      import(`${base}/services/capacity-overview.service`),
      import(`${base}/services/capacity-workers.service`),
    ]);
  config.resetCapacityInventoryConfigForTests();
  const settings = {
    ...supplyFixtures.testConfig({ horizonMonths: 6, maxFutureStartDays: 7, reservationMode: 'nonProduction' }),
  };
  const repository = new inventory.CapacityReservationRepository();
  const generation = new generationModule.CapacityGenerationService(repository, settings, clock, { listVendorRange: async () => [] });
  const intake = new intakeModule.CommitmentIntakeService(repository, generation, settings, clock);
  const catalog = {
    resolve: async (query: { packageId: string; vehicleType: string; communityId: string }) => ({
      ...reservationFixtures.buildRequirements({
        packageId: query.packageId,
        visitWindow: { visitWindowId: 'morning', label: 'Morning', allDay: false, startTime: '06:00', endTime: '09:00', preferredDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] },
        services: services(),
        sales: { communityId: query.communityId, vendorId: 'vendor-1', fulfilmentVendorIds: ['vendor-1'], capacityCommitmentIds: [] },
      }),
      vehicleType: query.vehicleType,
    }),
  };
  const planning = new planningModule.AllocationPlanningService(repository, catalog, settings, clock);
  const reservations = new reservationModule.CapacityReservationService(repository, settings, clock);
  const renewals = new renewalModule.RenewalCapacityService(repository, settings, clock);
  const extension = new extensionModule.RenewalExtensionService(repository, settings, clock);
  const revision = new revisionModule.ScheduleRevisionService(repository, settings, clock);
  const transfers = new transferModule.AllocationTransferService(repository, clock, generation);
  const audit = new auditModule.ReservationAuditService(repository, settings, clock);
  const overview = new overviewModule.CapacityOverviewService(repository, settings, () => clock.now());
  const workers = new workersModule.CapacityWorkersService(repository, generation, settings, clock);
  const { CapacityReservationRejectedError } = await import('../integrations/capacity-reservation.client');

  async function wire<T>(input: unknown, run: (payload: any) => Promise<unknown>): Promise<T> {
    try {
      return JSON.parse(JSON.stringify(await run(JSON.parse(JSON.stringify(input))))) as T;
    } catch (error) {
      if (!(error instanceof BaseError)) throw error;
      throw new CapacityReservationRejectedError({ code: error.code as never, message: error.message, statusCode: error.statusCode, ...(error.retryable !== undefined ? { retryable: error.retryable } : {}) });
    }
  }

  const gateway: CapacityReservationGateway = {
    prepare: (input) => wire(input, (payload) => planning.prepare(payload)),
    quote: (input) => wire(input, (payload) => planning.quote(payload)),
    getManifest: (manifestId) => wire({ manifestId }, (payload) => planning.getManifest(payload.manifestId)),
    hold: (input) => wire(input, (payload) => reservations.hold(payload)),
    confirm: (input) => wire(input, (payload) => reservations.confirm(payload)),
    release: (input) => wire(input, (payload) => reservations.release(payload)),
    getReservation: (reservationId) => wire({ reservationId }, (payload) => reservations.get(payload.reservationId)),
    findByPaymentAttempt: async (paymentAttemptId) => {
      try {
        return await wire({ paymentAttemptId }, (payload) => reservations.getByPaymentAttempt(payload.paymentAttemptId));
      } catch (error) {
        if ((error as { code?: string }).code === 'RESERVATION_NOT_FOUND') return null;
        throw error;
      }
    },
    listAllocations: (reservationId) => wire({ reservationId }, (payload) => reservations.listAllocations(payload.reservationId)),
    confirmRenewalCycle: (input) => wire(input, (payload) => renewals.confirmCycle(payload)),
    releaseRenewalCycles: (input) => wire(input, (payload) => renewals.releaseCycles(payload)),
    extendRenewalCycles: (input) => wire(input, (payload) => extension.extend(payload)),
    releasePlan: (input) => wire(input, (payload) => renewals.releasePlan(payload)),
    reviseSchedule: (input) => wire(input, (payload) => revision.revise(payload)),
    resolveEngine: async () => ({ engine: 'v2' }) as never,
    transferAllocation: (input) => wire(input, (payload) => transfers.transfer(payload)),
    listTransferTargets: (input) => wire(input, (payload) => transfers.listTargets(payload)),
  };

  /** An accepted commitment of one team, as Vendor announces it, and the inventory it creates. */
  async function commit(input: { communityId: string; crewId: string; staffIds: string[]; from?: string }): Promise<string> {
    const members: CommitmentWorkforce['members'] = input.staffIds.map((memberId) => ({ memberId, effectiveFrom: '2027-01-01', effectiveTo: null }));
    const capacityPoolId = `pool-${input.communityId}`;
    const supply: VendorCommitmentSupply = supplyFixtures.buildSupply({
      commitmentId: `commitment-${input.communityId}`, capacityPoolId, communityId: input.communityId, proposalId: `proposal-${input.communityId}`,
      crewIds: [input.crewId], workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'],
      workingIntervals: [{ startTime: '06:00', endTime: '09:00' }], breakIntervals: [], effectiveFrom: '2027-01-01', effectiveTo: '9999-12-31',
      operationalBufferPercent: 20, primaryOfferingId: 'pkg-1', supportedOfferingIds: ['pkg-1'],
      workforce: { capacityMode: 'WORKFORCE_BASED', coverageId: `coverage-${input.communityId}`, teamId: input.crewId, maxVisitsPerDay: null, members },
    });
    const result = await intake.ingest({ supply, source: 'event', eventId: `evt-${input.communityId}` });
    if (result.outcome !== 'applied') throw new Error(`Commitment ${result.outcome}`);
    await generate(capacityPoolId);
    return capacityPoolId;
  }

  /** What the daily inventory worker does. */
  async function generate(capacityPoolId: string): Promise<void> {
    const pool = await repository.getPool(capacityPoolId);
    if (pool.desiredInventoryRevision !== pool.activeInventoryRevision) await generation.run(capacityPoolId, pool.desiredInventoryRevision, 600_000);
  }

  /** The scheduled job that keeps six months of inventory ahead. */
  async function extendInventory(): Promise<void> {
    await workers.extendHorizons();
    await workers.runDueGenerations(() => 600_000);
  }

  return { gateway, commit, extendInventory, repository, reservations, audit, overview };
}
