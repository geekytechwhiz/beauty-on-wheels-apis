import type { PartnerActor, PartnerInternalClient, VendorContextSource } from '../../clients/partner-internal.client';
import {
  LambdaVendorAvailabilitySource,
  parseVendorAvailability,
  type VendorAvailabilityQuery,
} from '../../clients/vendor-availability.client';
import { parseVendorAvailabilityQuery, VendorAvailabilityService } from './vendor-availability.service';

const view = { vendorId: 'vendor-1', pools: [{ capacityPoolId: 'pool-1', communityId: 'community-1', profiles: [] }] };

function actor(overrides: Partial<PartnerActor> = {}): PartnerActor {
  return { userId: 'user-1', vendorId: 'vendor-1', roles: ['VENDOR'], permissions: [], correlationId: 'c-1', ...overrides };
}

function harness(membership?: VendorContextSource['membership'], contextMissing = false) {
  const calls: VendorAvailabilityQuery[] = [];
  const client = {
    readVendor: jest.fn(async () =>
      contextMissing ? {} : { vendorContext: { hasVendor: true, vendorId: 'vendor-1', nextAction: 'OPEN_VENDOR_DASHBOARD', membership } },
    ),
  } as unknown as PartnerInternalClient;
  const source = {
    getVendorPackageAvailability: jest.fn(async (query: VendorAvailabilityQuery) => {
      calls.push(query);
      return view;
    }),
  };
  return { service: new VendorAvailabilityService(client, source), calls, client };
}

describe('Phase 6 Partner BFF vendor availability', () => {
  it('P6-T33 owners and communities:manage holders read their own vendor view; the vendorId comes from the actor only', async () => {
    const owner = harness({ role: 'owner', permissions: [] });
    await expect(owner.service.get(actor(), { fromDate: '2027-01-04' })).resolves.toEqual(view);
    expect(owner.calls).toEqual([{ fromDate: '2027-01-04', vendorId: 'vendor-1' }]);

    const manager = harness({ role: 'staff', permissions: ['communities:manage'] });
    await manager.service.get(actor({ roles: ['BUDDY'] }), { vendorId: 'vendor-2' } as never);
    expect(manager.calls[0].vendorId).toBe('vendor-1');

    const admin = harness();
    await admin.service.get(actor({ roles: ['ADMIN'], vendorId: 'vendor-9' }), {});
    expect(admin.client.readVendor).not.toHaveBeenCalled();
    expect(admin.calls[0].vendorId).toBe('vendor-9');
  });

  it('P6-T34 staff without capacity permission, a missing membership role and missing vendor context are refused before Availability is called', async () => {
    const staff = harness({ role: 'staff', permissions: ['visits:view'] });
    await expect(staff.service.get(actor({ roles: ['BUDDY'] }), {})).rejects.toMatchObject({ statusCode: 403 });
    expect(staff.calls).toHaveLength(0);

    const noRole = harness(undefined);
    await expect(noRole.service.get(actor(), {})).rejects.toMatchObject({ statusCode: 403 });

    const missing = harness(undefined, true);
    await expect(missing.service.get(actor(), {})).rejects.toMatchObject({ statusCode: 502 });
    expect(missing.calls).toHaveLength(0);
  });

  it('P6-T35 maps Availability errors, rejects a foreign vendor payload and validates the query', async () => {
    expect(() => parseVendorAvailability(JSON.stringify({ error: { code: 'UNAUTHORIZED_CALLER', message: 'not yours' } }), 'vendor-1')).toThrow(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(() => parseVendorAvailability(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'range' } }), 'vendor-1')).toThrow(
      expect.objectContaining({ statusCode: 400 }),
    );
    expect(() => parseVendorAvailability(JSON.stringify({ error: { code: 'DEPENDENCY_UNAVAILABLE' } }), 'vendor-1')).toThrow(
      expect.objectContaining({ statusCode: 502 }),
    );
    expect(() => parseVendorAvailability(JSON.stringify({ data: { ...view, vendorId: 'vendor-2' } }), 'vendor-1')).toThrow(
      expect.objectContaining({ statusCode: 502 }),
    );
    expect(() => parseVendorAvailability('not json', 'vendor-1')).toThrow(expect.objectContaining({ statusCode: 502 }));
    expect(parseVendorAvailability(JSON.stringify({ data: view }), 'vendor-1')).toEqual(view);

    await expect(new LambdaVendorAvailabilitySource({} as never, '').getVendorPackageAvailability({ vendorId: 'vendor-1' })).rejects.toMatchObject({
      statusCode: 502,
    });

    expect(parseVendorAvailabilityQuery({ fromDate: '2027-01-04', toDate: '2027-01-10', capacityPoolId: 'pool-1', vendorId: 'x' })).toEqual({
      fromDate: '2027-01-04',
      toDate: '2027-01-10',
      capacityPoolId: 'pool-1',
    });
    expect(() => parseVendorAvailabilityQuery({ fromDate: '04-01-2027' })).toThrow();
    expect(() => parseVendorAvailabilityQuery({ capacityPoolId: ['a'] })).toThrow();
  });
});
