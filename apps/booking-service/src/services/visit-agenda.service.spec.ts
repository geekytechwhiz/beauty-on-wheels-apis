import type { PackageVisitRecord } from '../types/package-visit.types';
import { VisitAgendaService } from './visit-agenda.service';

const visit = (over: object) =>
  ({
    visitId: 'v2-paid', planId: 'plan-v2', customerId: 'customer-1', vendorId: 'vendor-1', communityId: 'community-1', status: 'SCHEDULED',
    capacityEngine: 'v2', entitlementStatus: 'paid', visitWindowId: 'morning', requiredWorkers: 2, registrationNumber: 'KL07AB1234',
    visitWindowSnapshot: { visitWindowId: 'morning', startTime: '08:00', endTime: '12:00', timezone: 'Asia/Kolkata' },
    crewAssignment: { crewId: 'crew-1' }, ...over,
  }) as unknown as PackageVisitRecord;

const legacy = { capacityEngine: undefined, entitlementStatus: undefined };
const plans = {
  queryOpsSchedule: jest.fn(),
  listVendorVisitsForDate: jest.fn(),
  getPlan: jest.fn(async (planId: string) =>
    ({ planId, status: planId === 'plan-cancelled' ? 'CANCELLED' : 'AWAITING_FIRST_JOB', paymentStatus: planId === 'plan-unpaid' ? 'PENDING' : 'PAID' })),
};
const service = new VisitAgendaService(plans as never);
const page = (records: PackageVisitRecord[], lastEvaluatedKey?: object) =>
  plans.queryOpsSchedule.mockResolvedValue({ items: records.map((record) => ({ record })), lastEvaluatedKey });

beforeEach(() => jest.clearAllMocks());

describe('visit agenda', () => {
  it('returns only scheduled visits that are paid for', async () => {
    page([
      visit({}),
      visit({ visitId: 'renewal', entitlementStatus: 'renewalReserved' }),
      visit({ visitId: 'released', entitlementStatus: 'released' }),
      visit({ visitId: 'started', status: 'IN_PROGRESS' }),
      visit({ visitId: 'cancelled', status: 'CANCELLED' }),
      visit({ ...legacy, visitId: 'legacy-paid', planId: 'plan-paid' }),
      visit({ ...legacy, visitId: 'legacy-paid-2', planId: 'plan-paid' }),
      visit({ ...legacy, visitId: 'legacy-unpaid', planId: 'plan-unpaid' }),
      visit({ ...legacy, visitId: 'legacy-cancelled', planId: 'plan-cancelled' }),
    ]);
    const { visits } = await service.list({ date: '2027-01-06' });
    expect(visits.map((item) => item.visitId)).toEqual(['v2-paid', 'legacy-paid', 'legacy-paid-2']);
    expect(plans.getPlan).toHaveBeenCalledTimes(3);
  });

  it('shares ids and the purchased window, never the vehicle', async () => {
    page([visit({}), visit({ visitId: 'open', crewAssignment: undefined, visitWindowSnapshot: { visitWindowId: 'weekend', allDay: true, startTime: '00:00' } })]);
    const { visits } = await service.list({ date: '2027-01-06' });
    expect(visits[0]).toEqual({
      visitId: 'v2-paid', planId: 'plan-v2', customerId: 'customer-1', vendorId: 'vendor-1', communityId: 'community-1', crewId: 'crew-1',
      requiredWorkers: 2, windowId: 'morning', windowStart: '08:00', timezone: 'Asia/Kolkata',
    });
    expect(visits[1]).not.toHaveProperty('windowStart');
    expect(visits[1]).not.toHaveProperty('crewId');
  });

  it('continues from its own cursor and refuses one from another date', async () => {
    const key = { PK: 'p', SK: 's', GSI4PK: 'OPS_SCHEDULE#2027-01-06', GSI4SK: 'x' };
    page([], key);
    const { visits, nextCursor } = await service.list({ date: '2027-01-06' });
    expect(visits).toEqual([]);
    await service.list({ date: '2027-01-06', cursor: nextCursor });
    expect(plans.queryOpsSchedule).toHaveBeenLastCalledWith(expect.objectContaining({ exclusiveStartKey: key }));
    await expect(service.list({ date: '2027-01-07', cursor: nextCursor })).rejects.toThrow('cursor is not valid');
    await expect(service.list({ date: '2027-01-06', cursor: '%%%' })).rejects.toThrow('cursor is not valid');
    await expect(service.list({ date: 'tomorrow' })).rejects.toThrow('date must be');
  });

  it('reads one vendor from its own index', async () => {
    plans.listVendorVisitsForDate.mockResolvedValue([visit({})]);
    expect((await service.list({ date: '2027-01-06', vendorId: 'vendor-1' })).visits).toHaveLength(1);
    expect(plans.queryOpsSchedule).not.toHaveBeenCalled();
  });
});
