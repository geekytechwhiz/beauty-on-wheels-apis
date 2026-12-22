import { InvokeCommand } from '@aws-sdk/client-lambda';
import { ValidationError } from '@api-hub/utils';

import { env } from '../configs/env.config';
import {
  CatalogEntityLookupClient,
  CatalogMisconfiguredError,
  CatalogUnavailableError,
} from './catalog-entity-lookup';

function payload(body: unknown) {
  return { Payload: Buffer.from(JSON.stringify(body)) };
}

describe('CatalogEntityLookupClient.assertPackagesExist', () => {
  const previous = env.CATALOG_PACKAGE_STATUS_FUNCTION;
  let send: jest.Mock;
  let lookup: CatalogEntityLookupClient;

  beforeEach(() => {
    env.CATALOG_PACKAGE_STATUS_FUNCTION = 'catalog-dev-getCatalogPackageStatus';
    send = jest.fn();
    lookup = new CatalogEntityLookupClient({ send } as never);
  });

  afterEach(() => {
    env.CATALOG_PACKAGE_STATUS_FUNCTION = previous;
  });

  it('accepts published packages through an IAM invoke and never forwards the caller token', async () => {
    send.mockResolvedValue(payload({ data: { packages: [{ packageId: 'pkg-1', exists: true, status: 'published', published: true }] } }));
    await expect(
      lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }], 'Bearer vendor-token'),
    ).resolves.toBeUndefined();
    const command = send.mock.calls[0][0] as InvokeCommand;
    expect(command.input.FunctionName).toBe('catalog-dev-getCatalogPackageStatus');
    expect(JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString('utf8'))).toEqual({ packageIds: ['pkg-1'] });
    expect(JSON.stringify(command.input)).not.toContain('vendor-token');
  });

  it('rejects an unknown package as a validation error', async () => {
    send.mockResolvedValue(payload({ data: { packages: [{ packageId: 'pkg-x', exists: false, published: false }] } }));
    await expect(lookup.assertPackagesExist([{ packageId: 'pkg-x', enabled: true }])).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects an enabled unpublished package but allows a disabled reference to it', async () => {
    send.mockResolvedValue(payload({ data: { packages: [{ packageId: 'pkg-1', exists: true, status: 'paused', published: false }] } }));
    await expect(lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }])).rejects.toBeInstanceOf(ValidationError);
    await expect(lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: false }])).resolves.toBeUndefined();
  });

  it('reports a Catalog outage as a retryable 503, not a 502', async () => {
    send.mockRejectedValueOnce(Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' }));
    await expect(lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }])).rejects.toMatchObject({
      statusCode: 503,
      code: 'CATALOG_UNAVAILABLE',
    });
    send.mockResolvedValueOnce({ FunctionError: 'Unhandled', Payload: Buffer.from('{}') });
    await expect(lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }])).rejects.toBeInstanceOf(CatalogUnavailableError);
    send.mockResolvedValueOnce(payload({ error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'down', statusCode: 503 } }));
    await expect(lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }])).rejects.toBeInstanceOf(CatalogUnavailableError);
  });

  it('reports missing configuration or IAM as a non-retryable configuration error', async () => {
    env.CATALOG_PACKAGE_STATUS_FUNCTION = '';
    await expect(lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }])).rejects.toBeInstanceOf(CatalogMisconfiguredError);
    expect(send).not.toHaveBeenCalled();
    env.CATALOG_PACKAGE_STATUS_FUNCTION = 'catalog-dev-getCatalogPackageStatus';
    send.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    await expect(lookup.assertPackagesExist([{ packageId: 'pkg-1', enabled: true }])).rejects.toMatchObject({
      statusCode: 500,
      code: 'DEPENDENCY_MISCONFIGURED',
    });
  });

  it('does not call Catalog for an empty package list', async () => {
    await expect(lookup.assertPackagesExist([])).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});
