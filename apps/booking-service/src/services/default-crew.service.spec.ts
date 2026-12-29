import type { PackageVisitRecord } from '../types/package-visit.types';
import { DefaultCrewService } from './default-crew.service';

const visits = [{ visitId: 'v', planId: 'p', ordinal: 1, vendorId: 'vendor-1', communityId: 'c', status: 'SCHEDULED', serviceDate: '2026-12-29' }] as PackageVisitRecord[];
const input = { vendorId: 'vendor-1', offeringId: 'o', visits, now: '2026-12-28T00:00:00.000Z' };
const plans = { listVendorVisitsForDate: jest.fn().mockResolvedValue([]) };
const crews = { listCrews: jest.fn().mockResolvedValue([]) };

describe('DefaultCrewService', () => {
  it('returns the visits unassigned when Vendor cannot answer', async () => {
    const service = new DefaultCrewService(plans, { listSupply: jest.fn().mockRejectedValue(new Error('down')) }, crews);
    await expect(service.assign(input)).resolves.toBe(visits);
  });

  it('stops waiting after its time budget', async () => {
    const service = new DefaultCrewService(plans, { listSupply: () => new Promise(() => undefined) }, crews, 5);
    await expect(service.assign(input)).resolves.toBe(visits);
  });

  it('reads no bookings when the community has no commitment', async () => {
    const service = new DefaultCrewService(plans, { listSupply: jest.fn().mockResolvedValue([]) }, crews);
    await expect(service.assign(input)).resolves.toBe(visits);
    expect(plans.listVendorVisitsForDate).not.toHaveBeenCalled();
  });
});
