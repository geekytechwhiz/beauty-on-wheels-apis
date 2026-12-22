import '../testing/capacity-test-env.test-helper';

import * as handlers from './capacity-reservation-internal';

const REQUEST_HANDLERS = [
  'prepareCapacityAllocation',
  'getCapacityAllocationManifest',
  'holdPlanCapacity',
  'confirmPlanCapacity',
  'releasePlanCapacity',
  'getPlanCapacityReservation',
  'listPlanCapacityReservations',
  'getReservationAllocations',
  'acquireCapacitySupplyFence',
  'releaseCapacitySupplyFence',
  'migrateReservationAllocation',
  'auditCapacityReservations',
  'updateCapacityConflict',
] as const;

const HTTP_EVENTS = [{ requestContext: {} }, { httpMethod: 'POST' }, { routeKey: 'POST /x' }, { rawPath: '/x' }];

const BYPASS_ATTEMPTS = [{}, { reservationMode: 'nonProduction' }, { executionMode: 'nonProduction', inventoryMode: 'authoritative' }];

describe('capacity reservation internal handlers', () => {
  it.each(REQUEST_HANDLERS.flatMap((name) => HTTP_EVENTS.map((event) => [name, event] as const)))(
    'P3-T50 %s refuses API Gateway event %o',
    async (name, event) => {
      const handler = handlers[name] as (input: unknown) => Promise<unknown>;
      expect(await handler(event)).toEqual({ error: expect.objectContaining({ code: 'FORBIDDEN', statusCode: 403 }) });
    },
  );

  it.each(BYPASS_ATTEMPTS)('P3-T51 reservation writes stay disabled by default for request %o', async (event) => {
    delete process.env.CAPACITY_RESERVATION_MODE;
    expect(await handlers.holdPlanCapacity(event)).toEqual({
      error: expect.objectContaining({ code: 'RESERVATIONS_DISABLED', statusCode: 409 }),
    });
    expect(await handlers.prepareCapacityAllocation(event)).toEqual({
      error: expect.objectContaining({ code: 'RESERVATIONS_DISABLED' }),
    });
  });
});
