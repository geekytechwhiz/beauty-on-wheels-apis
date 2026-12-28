import { ValidationError } from '@api-hub/utils';

import { OpsDispatchService } from './ops-dispatch.service';

const adminRequest = (query: Record<string, string> = {}) =>
  ({
    query,
    params: query,
    context: {
      userContext: { userId: 'admin-1', roles: ['platform_admin'] },
      authContext: { userId: 'admin-1', identityId: 'admin-1', roles: ['platform_admin'] },
      correlationId: 'corr-1',
    },
  }) as any;

describe('OpsDispatchService', () => {
  const plans = {
    queryOpsSchedule: jest.fn(),
  };
  const users = { getProfile: jest.fn() };
  const service = new OpsDispatchService(plans as any, users);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('requires communityId for demand reads', async () => {
    await expect(
      service.readDemand(
        adminRequest({ fromDate: '2026-11-01', toDate: '2026-11-07' }),
      ),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('returns indexed demand totals with 30-minute slot units and completeness metadata', async () => {
    plans.queryOpsSchedule.mockResolvedValue({
      items: [
        {
          record: {
            visitId: 'visit-1',
            planId: 'plan-1',
            vendorId: 'vendor-1',
            communityId: 'community-1',
            visitWindowId: 'morning',
            visitWindowName: 'Morning',
            status: 'SCHEDULED',
            durationMinutes: 45,
            serviceName: 'Exterior wash',
            schedule: { date: '2026-11-01', startTime: '08:00', endTime: '08:45' },
          },
          resumeKey: {},
        },
      ],
      lastEvaluatedKey: undefined,
    });

    const result = await service.readDemand(
      adminRequest({
        communityId: 'community-1',
        fromDate: '2026-11-01',
        toDate: '2026-11-01',
      }),
    );

    expect(result.completeness).toBe('indexedRows');
    expect(result.unit).toMatchObject({ name: 'slotUnit', minutes: 30 });
    expect(result.totals).toMatchObject({
      demandVisits: 1,
      demandSlotUnits: 2,
      scheduled: 1,
    });
    expect(result.byWindow[0]).toMatchObject({
      visitWindowId: 'morning',
      demandSlotUnits: 2,
    });
  });

  it('adds the customer contact and the time of the status', async () => {
    users.getProfile.mockResolvedValue({
      communityIds: [],
      firstName: 'Test',
      lastName: 'Customer',
      phone: '+919000000001',
    });
    const record = {
      planId: 'plan-1',
      customerId: 'customer-1',
      vendorId: 'vendor-1',
      durationMinutes: 30,
      registrationNumber: 'KL07AB1234',
      parkingBay: 'B-12',
      scheduleStartDate: '2026-11-03',
      startedAt: '2026-11-03T04:00:00.000Z',
    };
    plans.queryOpsSchedule.mockResolvedValue({
      items: [
        { record: { ...record, visitId: 'visit-1', status: 'IN_PROGRESS' }, resumeKey: {} },
        {
          record: { ...record, visitId: 'visit-2', status: 'COMPLETED', completedAt: '2026-11-03T04:35:00.000Z' },
          resumeKey: {},
        },
      ],
      lastEvaluatedKey: undefined,
    });

    const { items } = await service.listDispatch(adminRequest({ date: '2026-11-03' }));

    expect(users.getProfile).toHaveBeenCalledTimes(1);
    expect(items[0]).toMatchObject({
      statusChangedAt: '2026-11-03T04:00:00.000Z',
      parkingBay: 'B-12',
      customer: { customerId: 'customer-1', profile: 'found', name: 'Test Customer', phone: '+919000000001' },
    });
    expect(items[1]).toMatchObject({ statusChangedAt: '2026-11-03T04:35:00.000Z' });
  });

  it('still lists the visits when User Service does not answer', async () => {
    users.getProfile.mockRejectedValue(new Error('timeout'));
    plans.queryOpsSchedule.mockResolvedValue({
      items: [
        {
          record: { visitId: 'visit-1', customerId: 'customer-1', status: 'SCHEDULED', durationMinutes: 30 },
          resumeKey: {},
        },
      ],
      lastEvaluatedKey: undefined,
    });

    const { items } = await service.listDispatch(adminRequest({ date: '2026-11-03' }));

    expect(items[0].customer).toEqual({ customerId: 'customer-1', profile: 'unavailable' });
  });

  it('pages dispatch visits without inventing a population total', async () => {
    plans.queryOpsSchedule.mockResolvedValue({
      items: [
        {
          record: {
            visitId: 'visit-1',
            planId: 'plan-1',
            vendorId: 'vendor-1',
            communityId: 'community-1',
            visitWindowId: 'morning',
            visitWindowName: 'Morning',
            status: 'SCHEDULED',
            durationMinutes: 30,
            serviceName: 'Exterior wash',
            registrationNumber: 'KL07AB1234',
            schedule: { date: '2026-11-03', startTime: '08:00', endTime: '08:30' },
            crewAssignment: { crewId: 'crew-1', assignedAt: '2026-11-02T10:00:00.000Z' },
          },
          resumeKey: { GSI4PK: 'OPS_SCHEDULE#2026-11-03', GSI4SK: 'a' },
        },
      ],
      lastEvaluatedKey: undefined,
    });

    const result = await service.listDispatch(
      adminRequest({ date: '2026-11-03', communityId: 'community-1' }),
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      visitId: 'visit-1',
      slotUnits: 1,
      assignedCrew: { crewId: 'crew-1' },
    });
    expect(result.pagination).toMatchObject({
      total: null,
      totalAvailability: 'unavailable',
      hasMore: false,
    });
    expect(result.coverage.includesVisitsWrittenBeforeIndex).toBe(false);
  });
});
