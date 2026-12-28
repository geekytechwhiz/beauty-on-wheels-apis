import { LambdaVendorRosterGateway, VendorRosterUnavailableError } from './vendor-roster.client';

const invoker = (payload: unknown, functionError?: string) => ({
  invoke: jest.fn().mockResolvedValue({ functionError, payload: JSON.stringify(payload) }),
});

describe('LambdaVendorRosterGateway', () => {
  it('returns active staff on active crews of the requested vendor only', async () => {
    const gateway = new LambdaVendorRosterGateway(invoker({
      data: {
        crews: [
          { crewId: 'crew-1', vendorId: 'vendor-1', status: 'ACTIVE', staff: [
            { staffId: 's2', status: 'ACTIVE' },
            { staffId: 's1', status: 'ACTIVE', name: 'Asha' },
            { staffId: 's5', status: 'INACTIVE' },
          ] },
          { crewId: 'crew-2', vendorId: 'vendor-1', status: 'ACTIVE', staff: [{ staffId: 's1', status: 'ACTIVE', name: 'Asha' }] },
          { crewId: 'crew-3', vendorId: 'vendor-1', status: 'INACTIVE', staff: [{ staffId: 's6', status: 'ACTIVE' }] },
          { crewId: 'crew-9', vendorId: 'vendor-2', status: 'ACTIVE', staff: [{ staffId: 'x1', status: 'ACTIVE' }] },
        ],
      },
    }), 'fn');
    await expect(gateway.listActiveCrewStaff('vendor-1')).resolves.toEqual([
      { staffId: 's1', name: 'Asha', crewIds: ['crew-1', 'crew-2'] },
      { staffId: 's2', crewIds: ['crew-1'] },
    ]);
  });

  it.each([
    ['unconfigured', new LambdaVendorRosterGateway(invoker({ data: { crews: [] } }), '')],
    ['function error', new LambdaVendorRosterGateway(invoker({}, 'Unhandled'), 'fn')],
    ['error envelope', new LambdaVendorRosterGateway(invoker({ error: { code: 'X' } }), 'fn')],
    ['malformed crew', new LambdaVendorRosterGateway(invoker({ data: { crews: [{ crewId: 'c' }] } }), 'fn')],
  ])('fails closed on %s', async (_label, gateway) => {
    await expect(gateway.listActiveCrewStaff('vendor-1')).rejects.toBeInstanceOf(VendorRosterUnavailableError);
  });
});
