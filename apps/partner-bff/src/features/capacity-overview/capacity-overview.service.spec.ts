import type { PartnerActor, PartnerInternalClient } from '../../clients/partner-internal.client';
import { LambdaAvailabilityInternalClient, type VendorCapacityOverview } from '../../clients/availability-internal.client';
import { CapacityOverviewService } from './capacity-overview.service';

const actor: PartnerActor = { userId: 'user-1', vendorId: 'vendor-1', roles: ['VENDOR'], permissions: [], correlationId: 'c-1' };
const overview = { vendorId: 'vendor-1', pools: [], dates: [], issues: [], truncated: false } as unknown as VendorCapacityOverview;
const partner = (role: 'owner' | 'staff', permissions: string[] = []) => ({
  readVendor: jest.fn(async () => ({ vendorContext: { vendorId: 'vendor-1', membership: { role, permissions } } })),
}) as unknown as PartnerInternalClient;

describe('CapacityOverviewService', () => {
  it('always asks for the authorized vendor', async () => {
    const getVendorCapacityOverview = jest.fn().mockResolvedValue(overview);
    const service = new CapacityOverviewService(partner('owner'), { getVendorCapacityOverview }, () => new Date('2026-11-13T00:00:00Z'));
    await expect(service.get(actor, { communityId: 'c-1', vendorId: 'vendor-9' } as never)).resolves.toMatchObject({ schemaVersion: '1.0', vendorId: 'vendor-1' });
    expect(getVendorCapacityOverview).toHaveBeenCalledWith({ communityId: 'c-1', vendorId: 'vendor-1' });
  });

  it('needs the owner or communities:manage', async () => {
    const getVendorCapacityOverview = jest.fn().mockResolvedValue(overview);
    await expect(new CapacityOverviewService(partner('staff'), { getVendorCapacityOverview }).get(actor, {})).rejects.toMatchObject({ statusCode: 403 });
    expect(getVendorCapacityOverview).not.toHaveBeenCalled();
    await expect(new CapacityOverviewService(partner('staff', ['communities:manage']), { getVendorCapacityOverview }).get(actor, {})).resolves.toBeDefined();
  });

  it('refuses an answer for another vendor', async () => {
    const lambda = { send: jest.fn().mockResolvedValue({ Payload: Buffer.from(JSON.stringify({ data: { ...overview, vendorId: 'vendor-2' } })) }) };
    const client = new LambdaAvailabilityInternalClient(lambda as never, { readiness: 'a', staffAvailability: 'b', overview: 'c' });
    await expect(client.getVendorCapacityOverview({ vendorId: 'vendor-1' })).rejects.toMatchObject({ statusCode: 502 });
  });
});
