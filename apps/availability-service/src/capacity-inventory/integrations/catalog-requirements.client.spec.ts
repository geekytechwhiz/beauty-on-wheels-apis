import { CapacityReservationError } from '../domain/reservation-errors';
import { CAPACITY_METRIC, setCapacityMetricSink, type CapacityMetricName } from '../services/capacity-metrics';
import { buildRequirements } from '../testing/reservation-fixtures.test-helper';
import { LambdaCatalogRequirementsClient, type CatalogRequirementsQuery } from './catalog-requirements.client';
import type { LambdaInvoker } from './vendor-supply.client';

const QUERY: CatalogRequirementsQuery = {
  packageId: 'offering-1',
  communityId: 'community-1',
  vehicleType: 'sedan',
  visitWindowId: 'morning',
};

function client(invoke: LambdaInvoker['invoke'], functionName = 'catalog-test-getPackageAllocationRequirements') {
  return new LambdaCatalogRequirementsClient({ invoke }, { functionName, timeoutMs: 1_000, maxAttempts: 3, backoffMs: 0 });
}

const ok = (data: unknown) => async () => ({ payload: JSON.stringify({ data }) });

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CapacityReservationError) return error.reservationCode;
    throw error;
  }
  throw new Error('expected rejection');
}

describe('LambdaCatalogRequirementsClient', () => {
  let metrics: CapacityMetricName[];
  beforeEach(() => {
    metrics = [];
    setCapacityMetricSink({ record: (name) => metrics.push(name) });
  });
  afterAll(() => setCapacityMetricSink(undefined));

  it('P3-T15 returns validated requirements and forwards the correlation id', async () => {
    const invoke = jest.fn(ok(buildRequirements()));
    const result = await client(invoke).resolve(QUERY, 'corr-1');
    expect(result.services[0]).toMatchObject({ serviceId: 'exterior-wash', durationMinutes: 45 });
    expect(invoke).toHaveBeenCalledWith('catalog-test-getPackageAllocationRequirements', { ...QUERY, correlationId: 'corr-1' }, 1_000);
  });

  it('P3-T16 refuses to run without a configured function name', async () => {
    const invoke = jest.fn();
    expect(await codeOf(client(invoke, '  ').resolve(QUERY))).toBe('DEPENDENCY_MISCONFIGURED');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('P3-T17 maps Catalog business rejections without retrying', async () => {
    const cases: Array<[string, string]> = [
      ['SERVICE_DURATION_NOT_CONFIGURED', 'SERVICE_DURATION_NOT_CONFIGURED'],
      ['PACKAGE_NOT_SELLABLE', 'SALES_BLOCKED'],
      ['VISIT_WINDOW_NOT_SUPPORTED', 'VISIT_WINDOW_NOT_SUPPORTED'],
      ['PACKAGE_REVISION_CHANGED', 'MANIFEST_INVALID'],
      ['SOMETHING_NEW', 'DEPENDENCY_MISCONFIGURED'],
    ];
    for (const [catalogCode, expected] of cases) {
      const invoke = jest.fn(async () => ({ payload: JSON.stringify({ error: { code: catalogCode, message: 'no', statusCode: 409 } }) }));
      expect(await codeOf(client(invoke).resolve(QUERY))).toBe(expected);
      expect(invoke).toHaveBeenCalledTimes(1);
    }
  });

  it('P3-T18 retries transient failures and then reports the dependency as unavailable', async () => {
    const invoke = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'AbortError' }))
      .mockResolvedValueOnce({ payload: JSON.stringify({ error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'x', statusCode: 503 } }) })
      .mockImplementationOnce(ok(buildRequirements()));
    expect((await client(invoke).resolve(QUERY)).packageRevision).toBe(3);
    expect(invoke).toHaveBeenCalledTimes(3);

    const failing = jest.fn(async () => ({ functionError: 'Unhandled', payload: '{}' }));
    expect(await codeOf(client(failing).resolve(QUERY))).toBe('DEPENDENCY_UNAVAILABLE');
    expect(failing).toHaveBeenCalledTimes(3);
    expect(metrics).toContain(CAPACITY_METRIC.CATALOG_REQUIREMENTS_FAILURE);
  });

  it('P3-T19 rejects responses that violate the contract or answer a different question', async () => {
    const base = buildRequirements();
    const invalid = [
      { ...base, services: [{ ...base.services[0], durationMinutes: 0 }] },
      { ...base, services: [{ ...base.services[0], durationMinutes: 12.5 }] },
      { ...base, services: [] },
      { ...base, schemaVersion: 2 },
      { ...base, packageId: 'other' },
      { ...base, vehicleType: 'suv' },
      { ...base, sales: { ...base.sales, communityId: 'community-2' } },
    ];
    for (const data of invalid) {
      expect(await codeOf(client(jest.fn(ok(data))).resolve(QUERY))).toBe('DEPENDENCY_MISCONFIGURED');
    }
    expect(await codeOf(client(jest.fn(ok(base))).resolve({ ...QUERY, packageRevision: 4 }))).toBe('DEPENDENCY_MISCONFIGURED');
    expect(await codeOf(client(jest.fn(async () => ({ payload: 'not json' }))).resolve(QUERY))).toBe('DEPENDENCY_MISCONFIGURED');
  });
});
