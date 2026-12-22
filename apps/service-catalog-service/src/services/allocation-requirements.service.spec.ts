import { AllocationRequirementsService } from './allocation-requirements.service';
import { getPackageAllocationRequirements } from '../handlers/internal';

const NOW = '2027-01-01T00:00:00.000Z';

function revision(overrides: Record<string, unknown> = {}) {
  return {
    packageId: 'pkg-1',
    name: 'Exterior care',
    categoryId: 'cat-1',
    billingPeriod: 'monthly',
    status: 'published',
    version: 3,
    includedServices: [
      { name: 'Exterior wash', serviceKey: 'exterior', categoryId: 'cat-1', visitsPerPeriod: 8, durationMinutes: 10 },
      { name: 'Interior wash', serviceKey: 'interior', categoryId: 'cat-1', visitsPerPeriod: 2, durationMinutes: 20 },
    ],
    vehiclePricing: [{ vehicleType: 'SEDAN', price: 100000, durationMinutes: 120 }],
    visitWindows: [
      { visitWindowId: 'morning', label: 'Morning', startTime: '09:00', endTime: '12:00', preferredDays: ['MON', 'WED'] },
    ],
    ...overrides,
  };
}

function repository(overrides: { current?: unknown; control?: unknown; revision?: unknown } = {}) {
  return {
    getPackage: jest.fn(async () =>
      'current' in overrides ? overrides.current : { packageId: 'pkg-1', status: 'published', publishedVersion: 3 },
    ),
    getSalesControl: jest.fn(async () =>
      'control' in overrides
        ? overrides.control
        : { enabled: true, vendorId: 'vendor-1', fulfilmentVendorIds: ['vendor-1', 'vendor-2'], capacityCommitmentIds: ['c-1'] },
    ),
    getRevision: jest.fn(async () => ('revision' in overrides ? overrides.revision : revision())),
  };
}

const request = { packageId: 'pkg-1', communityId: 'community-1', vehicleType: 'SEDAN', visitWindowId: 'morning' };

function service(repo = repository()) {
  return new AllocationRequirementsService(repo as never, () => NOW);
}

describe('AllocationRequirementsService', () => {
  it('returns the published revision with per-visit durations from Catalog', async () => {
    const result = await service().resolve({ ...request, packageRevision: 3 });
    expect(result).toMatchObject({
      packageRevision: 3,
      billingPeriod: 'monthly',
      visitWindow: { visitWindowId: 'morning', startTime: '09:00', endTime: '12:00', preferredDays: ['MON', 'WED'] },
      services: [
        { serviceId: 'exterior', visitsPerPeriod: 8, durationMinutes: 10 },
        { serviceId: 'interior', visitsPerPeriod: 2, durationMinutes: 20 },
      ],
      sales: { fulfilmentVendorIds: ['vendor-1', 'vendor-2'] },
    });
  });

  it.each([
    ['unknown package', { current: null }, 'PACKAGE_NOT_FOUND'],
    ['sales disabled', { control: { enabled: false, fulfilmentVendorIds: [] } }, 'PACKAGE_NOT_SELLABLE'],
    ['no sales control', { control: null }, 'PACKAGE_NOT_SELLABLE'],
    ['unsupported vehicle', { revision: revision({ vehiclePricing: [{ vehicleType: 'SUV', price: 1, durationMinutes: 1 }] }) }, 'VEHICLE_TYPE_NOT_SUPPORTED'],
    ['unknown window', { revision: revision({ visitWindows: [] }) }, 'VISIT_WINDOW_NOT_SUPPORTED'],
    [
      'missing duration',
      { revision: revision({ includedServices: [{ name: 'x', serviceKey: 'x', categoryId: 'c', visitsPerPeriod: 1, durationMinutes: 0 }] }) },
      'SERVICE_DURATION_NOT_CONFIGURED',
    ],
  ])('rejects %s', async (_label, overrides, code) => {
    await expect(service(repository(overrides as never)).resolve(request)).rejects.toMatchObject({ code });
  });

  it('rejects a stale package revision', async () => {
    await expect(service().resolve({ ...request, packageRevision: 2 })).rejects.toMatchObject({ code: 'PACKAGE_REVISION_CHANGED' });
  });

  it('the internal handler refuses API Gateway shaped events', async () => {
    expect(await getPackageAllocationRequirements({ requestContext: {} } as never)).toEqual({
      error: expect.objectContaining({ code: 'FORBIDDEN', statusCode: 403 }),
    });
  });
});
