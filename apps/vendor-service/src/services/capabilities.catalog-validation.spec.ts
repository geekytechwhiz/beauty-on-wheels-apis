import { ForbiddenError, LambdaRequest, ValidationError } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { CatalogEntityLookupClient } from '../integrations/catalog-entity-lookup';
import { CapabilitiesRepository } from '../repositories/capabilities.repository';
import { VendorsRepository } from '../repositories/vendors.repository';
import { CapabilitiesService } from './capabilities.service';

/**
 * Phase 4 release blocker: vendor-token capability updates with packages failed
 * with 502 because the package check forwarded the vendor token to an admin-only
 * Catalog route. Uses the authorizer userId (authContext) the deployed path uses.
 */
function vendorRequest(userId: string, body: unknown): LambdaRequest {
  return {
    pathParameters: { vendorId: 'vendor-1' },
    params: { vendorId: 'vendor-1' },
    body,
    event: { headers: { Authorization: 'Bearer vendor-token' } },
    context: {
      authContext: { userId, roles: ['vendor_owner'] },
      userContext: { userId },
      authHeader: 'Bearer vendor-token',
    },
  } as unknown as LambdaRequest;
}

const body = {
  vehicleTypes: ['SEDAN'],
  washMethods: [],
  serviceTypes: [],
  services: [],
  packages: [{ packageId: 'pkg-1', enabled: true }],
};

describe('capability updates validate packages service-to-service (P4-T02, P4-T03)', () => {
  const previous = env.CATALOG_PACKAGE_STATUS_FUNCTION;
  let send: jest.Mock;
  let repository: jest.Mocked<CapabilitiesRepository>;
  let service: CapabilitiesService;

  beforeEach(() => {
    env.CATALOG_PACKAGE_STATUS_FUNCTION = 'catalog-dev-getCatalogPackageStatus';
    send = jest.fn();
    repository = {
      getCapabilities: jest.fn().mockResolvedValue(null),
      putCapabilities: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<CapabilitiesRepository>;
    const vendors = {
      getVendorById: jest.fn().mockResolvedValue({ vendorId: 'vendor-1', ownerUserId: 'owner-1', status: 'ACTIVE' }),
    } as unknown as jest.Mocked<VendorsRepository>;
    service = new CapabilitiesService(repository, vendors, new CatalogEntityLookupClient({ send } as never));
  });

  afterEach(() => {
    env.CATALOG_PACKAGE_STATUS_FUNCTION = previous;
  });

  function catalogSays(entry: Record<string, unknown>) {
    send.mockResolvedValue({ Payload: Buffer.from(JSON.stringify({ data: { packages: [{ packageId: 'pkg-1', ...entry }] } })) });
  }

  it('P4-T02 lets the vendor owner save a published package', async () => {
    catalogSays({ exists: true, status: 'published', published: true });
    const result = await service.updatevendorcapabilities(vendorRequest('owner-1', body));
    expect(result.packageIds).toEqual(['pkg-1']);
    expect(repository.putCapabilities).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('P4-T03 rejects another user before Catalog is consulted', async () => {
    catalogSays({ exists: true, status: 'published', published: true });
    await expect(service.updatevendorcapabilities(vendorRequest('intruder', body))).rejects.toBeInstanceOf(ForbiddenError);
    expect(send).not.toHaveBeenCalled();
    expect(repository.putCapabilities).not.toHaveBeenCalled();
  });

  it('rejects an unknown package with 400, not a gateway error', async () => {
    catalogSays({ exists: false, published: false });
    await expect(service.updatevendorcapabilities(vendorRequest('owner-1', body))).rejects.toBeInstanceOf(ValidationError);
    expect(repository.putCapabilities).not.toHaveBeenCalled();
  });

  it('surfaces a Catalog outage as a retryable 503 and saves nothing', async () => {
    send.mockRejectedValue(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    await expect(service.updatevendorcapabilities(vendorRequest('owner-1', body))).rejects.toMatchObject({ statusCode: 503 });
    expect(repository.putCapabilities).not.toHaveBeenCalled();
  });
});
