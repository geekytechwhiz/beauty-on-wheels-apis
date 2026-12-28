import { getCatalogPackageStatus } from '../handlers/internal';
import { PACKAGE_STATUS_LOOKUP_MAX_IDS, PackageStatusLookupError, PackageStatusService } from './package-status.service';

function repository(records: Record<string, { status: string } | null>) {
  return { getPackage: jest.fn(async (id: string) => (id in records ? records[id] : null)) };
}

describe('PackageStatusService', () => {
  it('reports existence and publication without commercial detail', async () => {
    const service = new PackageStatusService(repository({ 'pkg-1': { status: 'published' }, 'pkg-2': { status: 'paused' } }) as never);
    const result = await service.lookup({ packageIds: ['pkg-1', 'pkg-2', 'pkg-3', 'pkg-1'] });
    expect(result.packages).toEqual([
      { packageId: 'pkg-1', exists: true, status: 'published', published: true },
      { packageId: 'pkg-2', exists: true, status: 'paused', published: false },
      { packageId: 'pkg-3', exists: false, published: false },
    ]);
  });

  it('states the most demanding visit so Vendor can check that a team can deliver the package', async () => {
    const includedServices = [{ durationMinutes: 10 }, { durationMinutes: 45, requiredWorkers: 2 }];
    const service = new PackageStatusService(repository({ 'pkg-1': { status: 'published', includedServices } as never }) as never);
    expect((await service.lookup({ packageIds: ['pkg-1'] })).packages[0].workload).toEqual({ visitDurationMinutes: 45, requiredWorkers: 2 });
  });

  it('rejects malformed and oversized requests', async () => {
    const service = new PackageStatusService(repository({}) as never);
    await expect(service.lookup({})).rejects.toBeInstanceOf(PackageStatusLookupError);
    await expect(service.lookup({ packageIds: ['../admin'] })).rejects.toBeInstanceOf(PackageStatusLookupError);
    const many = Array.from({ length: PACKAGE_STATUS_LOOKUP_MAX_IDS + 1 }, (_, index) => `pkg-${index}`);
    await expect(service.lookup({ packageIds: many })).rejects.toBeInstanceOf(PackageStatusLookupError);
  });
});

describe('getCatalogPackageStatus handler', () => {
  it('is not reachable through API Gateway', async () => {
    const result = await getCatalogPackageStatus({ httpMethod: 'GET', requestContext: {}, packageIds: ['pkg-1'] } as never);
    expect(result).toEqual({ error: expect.objectContaining({ code: 'FORBIDDEN', statusCode: 403 }) });
  });

  it('maps validation failures to a structured error', async () => {
    expect(await getCatalogPackageStatus({ packageIds: [] })).toEqual({
      error: expect.objectContaining({ code: 'VALIDATION_ERROR', statusCode: 400 }),
    });
  });
});
