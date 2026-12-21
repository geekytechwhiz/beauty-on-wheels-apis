jest.mock('../configs/env.config', () => ({
  env: {
    VENDOR_BASE_URL: 'https://vendors.example',
  },
}));

jest.mock('../integrations/vendor-self', () => ({
  resolveCallerVendor: jest.fn(),
}));

import { ConflictError, ForbiddenError, LambdaRequest, NotFoundError, UnauthorizedError } from '@api-hub/utils';

import { resolveCallerVendor } from '../integrations/vendor-self';
import { CatalogOfferingsService } from './catalog-offerings.service';

const resolveCaller = resolveCallerVendor as jest.MockedFunction<typeof resolveCallerVendor>;

const createBody = {
  vendorId: 'vend_demo_001',
  categoryId: 'cat_wash',
  offeringType: 'PACKAGE',
  name: 'Premium monthly wash',
  billingPeriod: 'monthly',
  currency: 'INR',
  vehiclePricing: [
    { vehicleType: 'HATCHBACK', price: 149900, durationMinutes: 45 },
  ],
  includedServices: [
    {
      name: 'Exterior wash',
      categoryId: 'cat_wash',
      visitsPerPeriod: 4,
      durationMinutes: 30,
    },
  ],
  visitWindows: [
    {
      visitWindowId: 'morning',
      label: 'Morning',
      startTime: '08:00',
      endTime: '12:00',
      preferredDays: ['MON', 'WED', 'FRI'],
      timezone: 'Asia/Kolkata',
    },
  ],
  status: 'draft',
};

function request(
  body: unknown,
  options: { roles?: string[]; params?: Record<string, string> } = {},
): LambdaRequest {
  const roles = options.roles ?? ['VENDOR'];
  return {
    body,
    params: options.params ?? {},
    event: { headers: { Authorization: 'Bearer token' } },
    context: {
      correlationId: 'corr-1',
      userContext: { userId: 'vendor-user-1', roles },
      authContext: { identityId: 'vendor-user-1', roles },
    },
  } as unknown as LambdaRequest;
}

describe('CatalogOfferingsService.create', () => {
  const offerings = {
    createOffering: jest.fn(),
    findByName: jest.fn(),
    findById: jest.fn(),
    updateOffering: jest.fn(),
  };
  const categories = {
    findById: jest.fn(),
  };
  const services = {
    getVendorDiscoveryState: jest.fn(),
    listBranchDiscoveryStates: jest.fn(),
    getPriceDiscoveryState: jest.fn(),
    listDiscoveryPointers: jest.fn(),
    replaceDiscovery: jest.fn(),
  };
  const packages = {};
  const communities = {
    addCommunities: jest.fn(),
    syncServiceActive: jest.fn(),
    listViews: jest.fn().mockResolvedValue([]),
  };

  const service = new CatalogOfferingsService(
    offerings as never,
    categories as never,
    services as never,
    packages as never,
    null,
    communities as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    resolveCaller.mockResolvedValue({ vendorId: 'vend_demo_001', role: 'owner' });
    categories.findById.mockResolvedValue({ categoryId: 'cat_wash', active: true });
    offerings.findByName.mockResolvedValue(null);
    offerings.createOffering.mockResolvedValue(undefined);
    services.getVendorDiscoveryState.mockResolvedValue(null);
    services.listBranchDiscoveryStates.mockResolvedValue([]);
    services.getPriceDiscoveryState.mockResolvedValue(null);
    services.listDiscoveryPointers.mockResolvedValue([]);
    services.replaceDiscovery.mockResolvedValue(undefined);
    communities.listViews.mockResolvedValue([]);
  });

  it('persists submitted vendorId and categoryId when the caller is authorized', async () => {
    const created = await service.create(request(createBody));

    expect(created.vendorId).toBe('vend_demo_001');
    expect(created.categoryId).toBe('cat_wash');
    expect(offerings.createOffering).toHaveBeenCalledWith(
      expect.objectContaining({
        vendorId: 'vend_demo_001',
        categoryId: 'cat_wash',
        name: 'Premium monthly wash',
      }),
    );
    expect(created.entitlements).toEqual([
      {
        serviceId: 'exterior-wash',
        quantity: 4,
        name: 'Exterior wash',
        durationMinutes: 30,
        categoryId: 'cat_wash',
      },
    ]);
  });

  it('rejects creating an offering for another vendor', async () => {
    resolveCaller.mockResolvedValue({ vendorId: 'other-vendor', role: 'owner' });

    await expect(service.create(request(createBody))).rejects.toBeInstanceOf(ForbiddenError);
    expect(offerings.createOffering).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated catalog writes', async () => {
    resolveCaller.mockRejectedValue(new UnauthorizedError('Unauthorized'));
    await expect(service.create({
      body: createBody,
      event: { headers: { Authorization: 'Bearer token' } },
      context: {},
    } as unknown as LambdaRequest)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('assigns communities and indexes GSI3 keys when published with auto-approve', async () => {
    const previous = process.env.COMMUNITY_OFFERING_AUTO_APPROVE;
    process.env.COMMUNITY_OFFERING_AUTO_APPROVE = 'true';
    communities.addCommunities.mockResolvedValue([
      { communityId: 'community-1', status: 'active', approvalStatus: 'approved', version: 1 },
    ]);

    try {
      await service.create(request({
        ...createBody,
        status: 'published',
        communityIds: ['community-1'],
      }));
      expect(communities.addCommunities).toHaveBeenCalledWith(
        expect.objectContaining({
          serviceId: expect.any(String),
          vendorId: 'vend_demo_001',
          active: true,
        }),
        ['community-1'],
      );
    } finally {
      if (previous === undefined) {
        delete process.env.COMMUNITY_OFFERING_AUTO_APPROVE;
      } else {
        process.env.COMMUNITY_OFFERING_AUTO_APPROVE = previous;
      }
    }
  });

  it('syncs community index serviceActive when an offering is published', async () => {
    const existing = {
      PK: 'OFFERING#off_1',
      SK: 'META',
      entityType: 'OFFERING',
      offeringId: 'off_1',
      offeringType: 'PACKAGE',
      vendorId: 'vend_demo_001',
      categoryId: 'cat_wash',
      name: 'Premium monthly wash',
      billingPeriod: 'monthly',
      currency: 'INR',
      vehiclePricing: createBody.vehiclePricing,
      vehicleTypes: ['HATCHBACK'],
      basePrice: 149900,
      durationMinutes: 45,
      includedServices: createBody.includedServices,
      visitWindows: createBody.visitWindows,
      status: 'draft',
      active: false,
      version: 1,
      displayOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    offerings.findById.mockResolvedValue(existing);
    offerings.updateOffering.mockResolvedValue(undefined);
    communities.syncServiceActive.mockResolvedValue(undefined);

    await service.patch(request(
      { status: 'published', expectedVersion: 1 },
      { params: { offeringId: 'off_1' } },
    ));

    expect(communities.syncServiceActive).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceId: 'off_1',
        active: true,
      }),
    );
  });

  it('rejects when the top-level categoryId does not exist', async () => {
    categories.findById.mockResolvedValue(null);

    await expect(service.create(request(createBody))).rejects.toBeInstanceOf(NotFoundError);
    expect(offerings.createOffering).not.toHaveBeenCalled();
  });

  it('rejects when the top-level categoryId is inactive', async () => {
    categories.findById.mockResolvedValue({ categoryId: 'cat_wash', active: false });

    await expect(service.create(request(createBody))).rejects.toBeInstanceOf(ConflictError);
    expect(offerings.createOffering).not.toHaveBeenCalled();
  });
});
