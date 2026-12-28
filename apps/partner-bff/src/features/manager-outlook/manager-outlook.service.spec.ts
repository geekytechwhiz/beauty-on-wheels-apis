import type { PartnerActor, PartnerInternalClient } from '../../clients/partner-internal.client';
import { ManagerOutlookService, parseManagerOutlookQuery } from './manager-outlook.service';

const actor: PartnerActor = { userId: 'user-1', vendorId: 'vendor-1', roles: ['VENDOR'], permissions: [], correlationId: 'c-1' };
const now = () => new Date('2027-01-05T03:00:00.000Z');
const totals = { visits: 2, minutes: 20, paymentPendingVisits: 1, paymentPendingMinutes: 10, unassignedVisits: 0 };
const outlook = {
  timezone: 'Asia/Kolkata', fromDate: '2027-01-05', toDate: '2027-01-06', sourceAsOf: '2027-01-05T03:00:00.000Z',
  days: [
    { date: '2027-01-05', ...totals, groups: [{ ...totals, crewId: 'crew-1', communityId: 'community-1', visitWindowId: 'morning' }] },
    { date: '2027-01-06', visits: 0, minutes: 0, paymentPendingVisits: 0, paymentPendingMinutes: 0, unassignedVisits: 0, groups: [] },
  ],
  exceptions: [{ planId: 'p-1', kind: 'coverageMissing', code: 'CAPACITY_UNAVAILABLE', message: 'full', openedAt: 'x', updatedAt: 'x' }],
  exceptionsTruncated: false,
};
const capacity = {
  vendorId: 'vendor-1', issues: [{ conflictId: 'i-1' }],
  dates: [{ date: '2027-01-05', sellableMinutes: 200, soldMinutes: 60, renewalReservedMinutes: 40, availableMinutes: 100, deficitMinutes: 0 }],
};

function build(overrides: { booking?: jest.Mock; capacity?: jest.Mock; vendor?: jest.Mock } = {}) {
  const readBooking = overrides.booking ?? jest.fn().mockResolvedValue(outlook);
  const readVendor = overrides.vendor ?? jest.fn().mockResolvedValue({ crews: [{ crewId: 'crew-1', name: 'Crew One' }], communities: [{ communityId: 'community-1', name: 'Lakeview' }] });
  const getVendorCapacityOverview = overrides.capacity ?? jest.fn().mockResolvedValue(capacity);
  return { readBooking, readVendor, getVendorCapacityOverview, service: new ManagerOutlookService({ readBooking, readVendor } as unknown as PartnerInternalClient, { getVendorCapacityOverview }, now) };
}

describe('ManagerOutlookService', () => {
  it('puts the workload beside the working minutes of the same dates, with names', async () => {
    const { service, getVendorCapacityOverview } = build();
    const result = await service.get(actor, { communityId: 'community-1' });
    expect(getVendorCapacityOverview).toHaveBeenCalledWith({ vendorId: 'vendor-1', fromDate: '2027-01-05', toDate: '2027-01-06', communityId: 'community-1' });
    expect(result.days[0]).toMatchObject({
      visits: 2, paymentPendingVisits: 1, capacity: { sellableMinutes: 200, committedMinutes: 100, availableMinutes: 100, deficitMinutes: 0 },
      groups: [{ crewName: 'Crew One', communityName: 'Lakeview' }],
    });
    expect(result.days[1].capacity).toBeNull();
    expect(result).toMatchObject({ exceptions: [{ planId: 'p-1' }], shortages: [{ conflictId: 'i-1' }] });
  });

  it('still answers when Availability or Vendor is down, and says so', async () => {
    const { service } = build({ capacity: jest.fn().mockRejectedValue(new Error('down')), vendor: jest.fn().mockRejectedValue(new Error('down')) });
    const result = await service.get(actor, {});
    expect(result.sections).toMatchObject({ capacity: { available: false }, crews: { available: false }, workload: { available: true } });
    expect(result.days[0].capacity).toBeNull();
    expect(result.shortages).toBeNull();
  });

  it('reads nothing else when Booking refuses the caller', async () => {
    const { service, readVendor, getVendorCapacityOverview } = build({ booking: jest.fn().mockRejectedValue(Object.assign(new Error('no'), { statusCode: 403 })) });
    await expect(service.get(actor, {})).rejects.toMatchObject({ statusCode: 403 });
    expect(readVendor).not.toHaveBeenCalled();
    expect(getVendorCapacityOverview).not.toHaveBeenCalled();
  });

  it('checks the query', () => {
    expect(parseManagerOutlookQuery({ date: '2027-01-07', days: '7', communityId: 'c-1' }, now())).toEqual({ date: '2027-01-07', upcomingDays: 7, communityId: 'c-1' });
    for (const bad of [{ days: '0' }, { days: '40' }, { days: 'x' }, { date: 'soon' }, { communityId: '../x' }]) {
      expect(() => parseManagerOutlookQuery(bad as Record<string, string>, now())).toThrow();
    }
  });
});
