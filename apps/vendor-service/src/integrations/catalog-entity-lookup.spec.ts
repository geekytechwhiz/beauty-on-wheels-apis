import { ValidationError } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { CatalogUnavailableError, HttpCatalogEntityLookup } from './catalog-entity-lookup';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HttpCatalogEntityLookup.assertPackagesExist', () => {
  const lookup = new HttpCatalogEntityLookup();
  const previousBase = env.CATALOG_BASE_URL;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    env.CATALOG_BASE_URL = 'https://catalog.example.test/dev/';
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
    env.CATALOG_BASE_URL = previousBase;
  });

  it('accepts a published package and forwards the caller authorization', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { packageId: 'pkg-1', status: 'published' } }));
    await expect(
      lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }], 'Bearer admin'),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://catalog.example.test/dev/admin/packages/pkg-1',
      expect.objectContaining({ method: 'GET', headers: { Authorization: 'Bearer admin' } }),
    );
  });

  it('rejects an unknown package with a validation error', async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { error: { message: 'not found' } }));
    await expect(
      lookup.assertPackagesExist([{ packageId: 'pkg-missing', enabled: true }]),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it.each(['draft', 'paused', 'archived'])('rejects an enabled %s package', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse(200, { data: { packageId: 'pkg-1', status } }));
    await expect(
      lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }]),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('fails closed when Catalog is unreachable, refuses the caller, or returns no status', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(
      lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }]),
    ).rejects.toBeInstanceOf(CatalogUnavailableError);
    fetchMock.mockResolvedValueOnce(jsonResponse(403, { error: { message: 'forbidden' } }));
    await expect(
      lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }]),
    ).rejects.toMatchObject({ statusCode: 502 });
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { data: { packageId: 'pkg-1' } }));
    await expect(
      lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }]),
    ).rejects.toBeInstanceOf(CatalogUnavailableError);
  });

  it('fails closed when CATALOG_BASE_URL is not configured', async () => {
    env.CATALOG_BASE_URL = '';
    await expect(
      lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }]),
    ).rejects.toBeInstanceOf(CatalogUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not call Catalog for an empty package list', async () => {
    await expect(lookup.assertPackagesExist([])).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
