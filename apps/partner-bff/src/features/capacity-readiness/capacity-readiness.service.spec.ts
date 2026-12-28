import { BaseError } from '@api-hub/utils';

import type { AvailabilityInternalClient, VendorCapacityReadiness } from '../../clients/availability-internal.client';
import { parseEnvelope } from '../../clients/availability-internal.client';
import type { PartnerActor, PartnerInternalClient } from '../../clients/partner-internal.client';
import { CapacityReadinessService, parseCapacityReadinessQuery } from './capacity-readiness.service';

const actor: PartnerActor = { userId: 'user-1', vendorId: 'vendor-1', roles: ['VENDOR'], permissions: [], correlationId: 'c-1' };
const readiness: VendorCapacityReadiness = { vendorId: 'vendor-1', status: 'notConfigured', reasonCodes: ['noPools'], pools: [], truncated: false };

function partner(role: 'owner' | 'staff', permissions: string[] = []): PartnerInternalClient {
  return {
    resolveOperationalAccess: jest.fn(),
    readBooking: jest.fn(),
    readVendor: jest.fn(async () => ({ vendorContext: { hasVendor: true, vendorId: 'vendor-1', status: 'ACTIVE', nextAction: 'OPEN_VENDOR_DASHBOARD', membership: { role, permissions } }, sourceAsOf: 'x' })),
    readCapacityCommitments: jest.fn(),
    readHomeSummary: jest.fn(),
  } as unknown as PartnerInternalClient;
}

const availability = (): AvailabilityInternalClient => ({
  getVendorCapacityReadiness: jest.fn(async () => readiness),
  getVendorStaffAvailability: jest.fn(),
  getVendorCapacityOverview: jest.fn(),
});

describe('CapacityReadinessService (Phase 8.4 G-06)', () => {
  it('returns readiness for the authorized vendor only', async () => {
    const source = availability();
    const result = await new CapacityReadinessService(partner('owner'), source, () => new Date('2026-11-13T00:00:00Z'))
      .get(actor, { fromDate: '2026-11-13', toDate: '2026-11-19' });
    expect(result).toEqual({ schemaVersion: '1.0', asOf: '2026-11-13T00:00:00.000Z', ...readiness });
    expect(source.getVendorCapacityReadiness).toHaveBeenCalledWith({ vendorId: 'vendor-1', fromDate: '2026-11-13', toDate: '2026-11-19' });
  });

  it('refuses staff without communities:manage before reading Availability', async () => {
    const source = availability();
    await expect(new CapacityReadinessService(partner('staff'), source).get(actor, {})).rejects.toMatchObject({ statusCode: 403 });
    expect(source.getVendorCapacityReadiness).not.toHaveBeenCalled();
    await expect(new CapacityReadinessService(partner('staff', ['communities:manage']), source).get(actor, {})).resolves.toMatchObject({ status: 'notConfigured' });
  });

  it('validates the query', () => {
    expect(parseCapacityReadinessQuery({ fromDate: '2026-11-13', toDate: '2026-11-14', communityId: 'community-1' }))
      .toEqual({ fromDate: '2026-11-13', toDate: '2026-11-14', communityId: 'community-1' });
    expect(() => parseCapacityReadinessQuery({ fromDate: '2026-11-13' })).toThrow('supplied together');
    expect(() => parseCapacityReadinessQuery({ fromDate: '13-11-2026', toDate: '2026-11-14' })).toThrow('YYYY-MM-DD');
    expect(() => parseCapacityReadinessQuery({ communityId: '../x' })).toThrow('communityId is invalid');
  });

  it('maps Availability envelopes without leaking internal errors', () => {
    expect(parseEnvelope(JSON.stringify({ data: { ok: true } }))).toEqual({ ok: true });
    expect(() => parseEnvelope(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'bad range', statusCode: 400 } })))
      .toThrow(expect.objectContaining({ statusCode: 400, message: 'bad range' }) as unknown as Error);
    let caught: unknown;
    try { parseEnvelope(JSON.stringify({ error: { code: 'DEPENDENCY_UNAVAILABLE', statusCode: 503, message: 'table x' } })); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(BaseError);
    expect(caught).toMatchObject({ statusCode: 502, code: 'DEPENDENCY_UNAVAILABLE', message: 'Availability Service rejected the request' });
    expect(() => parseEnvelope('not json')).toThrow('unreadable');
  });
});
