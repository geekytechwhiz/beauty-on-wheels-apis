import { PlatformPackagesService } from './platform-packages.service';

const actorRequest = (body: unknown, params: Record<string, string> = {}) => ({
  body, params,
  context: { userContext: { userId: 'admin-1', roles: ['ADMIN'] }, authContext: { identityId: 'admin-1', roles: ['ADMIN'] } },
}) as any;

const categoryId = 'fdd72eb1-2647-4b0a-b9df-347f96317e5d';

const packageBody = {
  name: 'Interior Care',
  description: 'Routine cabin cleaning for a tidy, comfortable interior.',
  categoryId,
  billingPeriod: 'monthly',
  currency: 'INR',
  displayOrder: 0,
  status: 'draft',
  includedServices: [{
    name: 'Cabin Vacuum and Surface Wipe',
    serviceKey: 'interior_clean',
    categoryId,
    description: 'Vacuum accessible interior surfaces and wipe dashboard and console areas.',
    visitsPerPeriod: 4,
    durationMinutes: 30,
  }],
  vehiclePricing: [
    { vehicleType: 'HATCHBACK', price: 64900, durationMinutes: 120 },
    { vehicleType: 'SEDAN', price: 74900, durationMinutes: 140 },
    { vehicleType: 'SUV', price: 84900, durationMinutes: 160 },
    { vehicleType: 'MUV', price: 89900, durationMinutes: 160 },
    { vehicleType: 'LUXURY', price: 119900, durationMinutes: 180 },
  ],
  visitWindows: [{
    visitWindowId: 'win-weekday-morn',
    label: 'Weekday Morning (06:30 - 09:30)',
    allDay: false,
    startTime: '06:30',
    endTime: '09:30',
    preferredDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
    timezone: 'Asia/Kolkata',
  }],
};

describe('PlatformPackagesService', () => {
  const categories = { findById: jest.fn() };
  const repository = { create: jest.fn(), save: jest.fn(), getPackage: jest.fn(), listRevisions: jest.fn(), listSalesControls: jest.fn(), getSalesControl: jest.fn(), saveSalesControl: jest.fn(), listEnabledForCommunity: jest.fn(), getRevision: jest.fn(), list: jest.fn(), listAllIndex: jest.fn() };
  const directory = { activeCommunityIds: jest.fn() };
  const coverage = { activeCommunityIds: jest.fn() };
  const commitments = { lookup: jest.fn() };
  const service = new PlatformPackagesService(
    repository as any,
    categories as any,
    directory as any,
    coverage as any,
    commitments as any,
    () => '2026-01-01T00:00:00.000Z',
  );

  beforeEach(() => {
    jest.clearAllMocks();
    categories.findById.mockResolvedValue({ active: true });
    commitments.lookup.mockResolvedValue([]);
  });

  it('creates a draft from the platform package body and returns the same shape', async () => {
    const created = await service.create(actorRequest(packageBody));
    expect(created).toMatchObject({
      status: 'draft',
      version: 1,
      currency: 'INR',
      billingPeriod: 'monthly',
      displayOrder: 0,
      includedServices: [expect.objectContaining({ serviceKey: 'interior_clean', visitsPerPeriod: 4, durationMinutes: 30 })],
      vehiclePricing: expect.arrayContaining([
        { vehicleType: 'HATCHBACK', price: 64900, durationMinutes: 120 },
        { vehicleType: 'LUXURY', price: 119900, durationMinutes: 180 },
      ]),
      visitWindows: packageBody.visitWindows,
    });
    expect(created).not.toHaveProperty('vendorId');
    expect(created).not.toHaveProperty('billingCadence');
    expect(created).not.toHaveProperty('retailPricing');
    expect(created).not.toHaveProperty('validityDays');
    expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({
      billingPeriod: 'monthly',
      vehiclePricing: packageBody.vehiclePricing,
      includedServices: packageBody.includedServices,
    }));
  });

  it('returns the stored package shape on get', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1', SK: 'META', entityType: 'PlatformPackage', packageId: 'pkg_1',
      ...packageBody, version: 1, createdAt: 'x', updatedAt: 'x', createdBy: 'admin-1', updatedBy: 'admin-1',
    });
    repository.listRevisions.mockResolvedValue([]);
    repository.listSalesControls.mockResolvedValue([]);
    const result = await service.get(actorRequest({}, { packageId: 'pkg_1' }));
    expect(result).toMatchObject({
      billingPeriod: 'monthly',
      vehiclePricing: packageBody.vehiclePricing,
      includedServices: packageBody.includedServices,
      visitWindows: packageBody.visitWindows,
      status: 'draft',
    });
    expect(result).not.toHaveProperty('retailPricing');
  });

  it('updates package fields and keeps the same response shape', async () => {
    const current = { PK: 'PLATFORM_PACKAGE#pkg_1', SK: 'META', entityType: 'PlatformPackage', packageId: 'pkg_1', ...packageBody, status: 'published', version: 2, publishedVersion: 2, createdAt: 'x', updatedAt: 'x', createdBy: 'admin-1', updatedBy: 'admin-1' };
    repository.getPackage.mockResolvedValue(current);
    const result = await service.patch(actorRequest({
      expectedVersion: 2,
      description: 'Updated copy',
      billingPeriod: 'weekly',
      vehiclePricing: [{ vehicleType: 'SEDAN', price: 75900, durationMinutes: 140 }],
    }, { packageId: 'pkg_1' }));
    expect(result).toMatchObject({
      status: 'draft',
      version: 3,
      publishedVersion: 2,
      billingPeriod: 'weekly',
      description: 'Updated copy',
      vehiclePricing: [{ vehicleType: 'SEDAN', price: 75900, durationMinutes: 140 }],
    });
    expect(repository.save).toHaveBeenCalledWith(expect.objectContaining({ status: 'draft', publishedVersion: 2, billingPeriod: 'weekly' }), 2);
  });

  it('keeps a published revision sellable while edits open a new draft', async () => {
    const current = { PK: 'PLATFORM_PACKAGE#pkg_1', SK: 'META', entityType: 'PlatformPackage', packageId: 'pkg_1', ...packageBody, status: 'published', version: 2, publishedVersion: 2, createdAt: 'x', updatedAt: 'x', createdBy: 'admin-1', updatedBy: 'admin-1' };
    repository.getPackage.mockResolvedValue(current);
    const result = await service.patch(actorRequest({ expectedVersion: 2, description: 'Updated copy' }, { packageId: 'pkg_1' }));
    expect(result).toMatchObject({ status: 'draft', version: 3, publishedVersion: 2 });
    expect(repository.save).toHaveBeenCalledWith(expect.objectContaining({ status: 'draft', publishedVersion: 2 }), 2);
  });

  it('refuses publish when visitWindows omit preferredDays', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      visitWindows: [{
        visitWindowId: 'win-weekday-morn',
        label: 'Weekday Morning (06:30 - 09:30)',
        startTime: '06:30',
        endTime: '09:30',
      }],
      status: 'draft',
      version: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    await expect(
      service.transition(actorRequest({ expectedVersion: 1 }, { packageId: 'pkg_1' }), 'published'),
    ).rejects.toThrow(/preferredDays/);
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('publishes with preferredDays and defaults missing timezone to Asia/Kolkata', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      visitWindows: [{
        visitWindowId: 'win-weekday-morn',
        label: 'Weekday Morning (06:30 - 09:30)',
        startTime: '06:30',
        endTime: '09:30',
        preferredDays: ['MON', 'WED', 'FRI'],
      }],
      status: 'draft',
      version: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    const result = await service.transition(
      actorRequest({ expectedVersion: 1 }, { packageId: 'pkg_1' }),
      'published',
    );
    expect(result).toMatchObject({
      status: 'published',
      version: 2,
      publishedVersion: 2,
      visitWindows: [{
        visitWindowId: 'win-weekday-morn',
        preferredDays: ['MON', 'WED', 'FRI'],
        timezone: 'Asia/Kolkata',
      }],
    });
  });

  it('lists sales controls with package labels and an exact filtered total', async () => {
    repository.listAllIndex.mockResolvedValue([
      { packageId: 'pkg_1', name: 'Weekend Exterior' },
    ]);
    repository.listSalesControls.mockResolvedValue([
      {
        packageId: 'pkg_1',
        communityId: 'community-1',
        enabled: false,
        reason: 'Capacity gap',
        vendorId: 'vendor-1',
        fulfilmentVendorIds: ['vendor-1'],
        capacityCommitmentIds: ['cmt-1'],
        version: 2,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        createdBy: 'admin-1',
        updatedBy: 'admin-1',
      },
    ]);
    const page = await service.listSalesControls(actorRequest({}, { status: 'held' }));
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({
      packageId: 'pkg_1',
      packageName: 'Weekend Exterior',
      communityId: 'community-1',
      eligibility: 'held',
      enabled: false,
    });
    expect(page.pagination).toMatchObject({ totalAvailability: 'complete', hasMore: false });
  });

  it('refuses sales enablement without active community coverage', async () => {
    repository.getPackage.mockResolvedValue({ PK: 'PLATFORM_PACKAGE#pkg_1', SK: 'META', entityType: 'PlatformPackage', packageId: 'pkg_1', ...packageBody, status: 'published', version: 1, publishedVersion: 1, createdAt: 'x', updatedAt: 'x', createdBy: 'admin-1', updatedBy: 'admin-1' });
    repository.getSalesControl.mockResolvedValue(null); directory.activeCommunityIds.mockResolvedValue(['community-1']); coverage.activeCommunityIds.mockResolvedValue([]);
    await expect(service.updateSalesControl(actorRequest({ enabled: true, reason: 'Initial launch', fulfilmentVendorIds: ['vendor-1'], capacityCommitmentIds: ['capacity-1'] }, { packageId: 'pkg_1', communityId: 'community-1' }))).rejects.toThrow('approved community coverage');
  });

  it('refuses sales enablement when a linked commitment does not hold capacity', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      status: 'published',
      version: 1,
      publishedVersion: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    repository.getSalesControl.mockResolvedValue(null);
    directory.activeCommunityIds.mockResolvedValue(['community-1']);
    coverage.activeCommunityIds.mockResolvedValue(['community-1']);
    commitments.lookup.mockResolvedValue([
      {
        commitmentId: 'cmt-1',
        vendorId: 'vendor-1',
        communityId: 'community-1',
        status: 'CANCELLED',
        quantity: 10,
        holdsCapacity: false,
        scope: { label: 'Exterior wash' },
        window: { startDate: '2025-12-01', endDate: '2026-01-31' },
      },
    ]);
    await expect(
      service.updateSalesControl(
        actorRequest(
          {
            enabled: true,
            reason: 'Open checkout after acceptance',
            fulfilmentVendorIds: ['vendor-1'],
            capacityCommitmentIds: ['cmt-1'],
          },
          { packageId: 'pkg_1', communityId: 'community-1' },
        ),
      ),
    ).rejects.toThrow(/cannot open sales/);
  });

  it('refuses sales enablement when a commitment is missing offeringId', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      status: 'published',
      version: 1,
      publishedVersion: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    repository.getSalesControl.mockResolvedValue(null);
    directory.activeCommunityIds.mockResolvedValue(['community-1']);
    coverage.activeCommunityIds.mockResolvedValue(['community-1']);
    commitments.lookup.mockResolvedValue([
      {
        commitmentId: 'cmt-legacy',
        vendorId: 'vendor-1',
        communityId: 'community-1',
        status: 'ACTIVE',
        quantity: 30,
        holdsCapacity: true,
        scope: { serviceScopeCode: 'service:CAR_WASH', label: 'Exterior wash' },
        window: { startDate: '2025-12-01', endDate: '2026-01-31' },
      },
    ]);
    await expect(
      service.updateSalesControl(
        actorRequest(
          {
            enabled: true,
            reason: 'Should fail closed without offeringId',
            fulfilmentVendorIds: ['vendor-1'],
            capacityCommitmentIds: ['cmt-legacy'],
          },
          { packageId: 'pkg_1', communityId: 'community-1' },
        ),
      ),
    ).rejects.toThrow(/missing offeringId/);
  });

  it('refuses sales enablement when commitment offeringId does not match the package', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      status: 'published',
      version: 1,
      publishedVersion: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    repository.getSalesControl.mockResolvedValue(null);
    directory.activeCommunityIds.mockResolvedValue(['community-1']);
    coverage.activeCommunityIds.mockResolvedValue(['community-1']);
    commitments.lookup.mockResolvedValue([
      {
        commitmentId: 'cmt-other-pkg',
        vendorId: 'vendor-1',
        communityId: 'community-1',
        status: 'ACTIVE',
        quantity: 30,
        holdsCapacity: true,
        scope: { offeringId: 'pkg_other', label: 'Exterior wash' },
        window: { startDate: '2025-12-01', endDate: '2026-01-31' },
      },
    ]);
    await expect(
      service.updateSalesControl(
        actorRequest(
          {
            enabled: true,
            reason: 'Wrong package commitment',
            fulfilmentVendorIds: ['vendor-1'],
            capacityCommitmentIds: ['cmt-other-pkg'],
          },
          { packageId: 'pkg_1', communityId: 'community-1' },
        ),
      ),
    ).rejects.toThrow(/scoped to package pkg_other, not pkg_1/);
  });

  it('refuses sales enablement when the commitment service window has ended', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      status: 'published',
      version: 1,
      publishedVersion: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    repository.getSalesControl.mockResolvedValue(null);
    directory.activeCommunityIds.mockResolvedValue(['community-1']);
    coverage.activeCommunityIds.mockResolvedValue(['community-1']);
    commitments.lookup.mockResolvedValue([
      {
        commitmentId: 'cmt-expired',
        vendorId: 'vendor-1',
        communityId: 'community-1',
        status: 'ACTIVE',
        quantity: 30,
        holdsCapacity: true,
        scope: { offeringId: 'pkg_1', label: 'Exterior wash' },
        window: { startDate: '2025-11-01', endDate: '2025-12-15' },
      },
    ]);
    await expect(
      service.updateSalesControl(
        actorRequest(
          {
            enabled: true,
            reason: 'Expired window should fail',
            fulfilmentVendorIds: ['vendor-1'],
            capacityCommitmentIds: ['cmt-expired'],
          },
          { packageId: 'pkg_1', communityId: 'community-1' },
        ),
      ),
    ).rejects.toThrow(/ended on 2025-12-15 and cannot open sales/);
  });

  it('opens sales only when community, coverage, and holding commitments align', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      status: 'published',
      version: 1,
      publishedVersion: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    repository.getSalesControl.mockResolvedValue(null);
    directory.activeCommunityIds.mockResolvedValue(['community-1']);
    coverage.activeCommunityIds.mockResolvedValue(['community-1']);
    commitments.lookup.mockResolvedValue([
      {
        commitmentId: 'cmt-1',
        vendorId: 'vendor-1',
        communityId: 'community-1',
        status: 'ACTIVE',
        quantity: 30,
        holdsCapacity: true,
        scope: { offeringId: 'pkg_1', label: 'Exterior wash' },
        window: { startDate: '2025-12-01', endDate: '2026-01-31' },
      },
    ]);
    const result = await service.updateSalesControl(
      actorRequest(
        {
          enabled: true,
          reason: 'Accepted capacity covers demand',
          fulfilmentVendorIds: ['vendor-1'],
          capacityCommitmentIds: ['cmt-1'],
          effectiveFrom: null,
          effectiveUntil: null,
        },
        { packageId: 'pkg_1', communityId: 'community-1' },
      ),
    );
    expect(result).toMatchObject({
      packageId: 'pkg_1',
      communityId: 'community-1',
      enabled: true,
      vendorId: 'vendor-1',
      fulfilmentVendorIds: ['vendor-1'],
      capacityCommitmentIds: ['cmt-1'],
      version: 1,
    });
    expect(result).not.toHaveProperty('effectiveFrom');
    expect(repository.saveSalesControl).toHaveBeenCalledWith(
      expect.objectContaining({
        vendorId: 'vendor-1',
        fulfilmentVendorIds: ['vendor-1'],
        GSI3PK: 'COMMUNITY#community-1',
        GSI3SK: `PLATFORM_PACKAGE#${categoryId}#pkg_1`,
      }),
      undefined,
    );
  });

  it('removes sparse GSI3 keys when sales is disabled for a community', async () => {
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      status: 'published',
      version: 1,
      publishedVersion: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    repository.getSalesControl.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'SALES#community-1',
      entityType: 'PlatformPackageSalesControl',
      packageId: 'pkg_1',
      categoryId,
      communityId: 'community-1',
      enabled: true,
      reason: 'was open',
      vendorId: 'vendor-1',
      fulfilmentVendorIds: ['vendor-1'],
      capacityCommitmentIds: ['cmt-1'],
      version: 1,
      createdAt: 'x',
      createdBy: 'admin-1',
      updatedAt: 'x',
      updatedBy: 'admin-1',
      GSI3PK: 'COMMUNITY#community-1',
      GSI3SK: `PLATFORM_PACKAGE#${categoryId}#pkg_1`,
    });

    await service.updateSalesControl(
      actorRequest(
        {
          enabled: false,
          reason: 'Paused for the community',
          fulfilmentVendorIds: ['vendor-1'],
          capacityCommitmentIds: ['cmt-1'],
          expectedVersion: 1,
        },
        { packageId: 'pkg_1', communityId: 'community-1' },
      ),
    );

    expect(repository.saveSalesControl).toHaveBeenCalledWith(
      expect.not.objectContaining({
        GSI3PK: expect.anything(),
        GSI3SK: expect.anything(),
      }),
      1,
    );
    const saved = repository.saveSalesControl.mock.calls[0][0];
    expect(saved.enabled).toBe(false);
    expect(saved.GSI3PK).toBeUndefined();
    expect(saved.GSI3SK).toBeUndefined();
  });

  it('returns vendorId on community package discovery from the sales-control GSI3 row', async () => {
    repository.listEnabledForCommunity.mockResolvedValue([
      {
        packageId: 'pkg_1',
        categoryId,
        communityId: 'community-1',
        enabled: true,
        vendorId: 'vendor-1',
        fulfilmentVendorIds: ['vendor-1', 'vendor-2'],
        capacityCommitmentIds: ['cmt-1'],
        version: 1,
        createdAt: 'x',
        updatedAt: 'x',
        createdBy: 'admin-1',
        updatedBy: 'admin-1',
        GSI3PK: 'COMMUNITY#community-1',
        GSI3SK: `PLATFORM_PACKAGE#${categoryId}#pkg_1`,
      },
    ]);
    repository.getPackage.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId: 'pkg_1',
      ...packageBody,
      status: 'published',
      version: 1,
      publishedVersion: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    repository.getRevision.mockResolvedValue({
      PK: 'PLATFORM_PACKAGE#pkg_1',
      SK: 'REVISION#0000000001',
      entityType: 'PlatformPackageRevision',
      revisionOf: 'pkg_1',
      packageId: 'pkg_1',
      ...packageBody,
      status: 'published',
      version: 1,
      publishedVersion: 1,
      createdAt: 'x',
      updatedAt: 'x',
      createdBy: 'admin-1',
      updatedBy: 'admin-1',
    });
    const page = await service.discover({
      query: { communityId: 'community-1' },
    } as any);
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({
      packageId: 'pkg_1',
      vendorId: 'vendor-1',
      fulfilmentVendorIds: ['vendor-1', 'vendor-2'],
      billingPeriod: 'monthly',
    });
  });
});
