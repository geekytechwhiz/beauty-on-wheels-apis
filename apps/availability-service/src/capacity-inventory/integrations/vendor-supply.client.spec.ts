import { buildSupply } from '../testing/supply-fixtures.test-helper';
import {
  LambdaVendorSupplyClient,
  VendorSupplyContractError,
  VendorSupplyUnavailableError,
  type LambdaInvoker,
} from './vendor-supply.client';

function client(responses: Array<{ functionError?: string; payload: string } | Error>) {
  const invoke = jest.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    if (next instanceof Error) throw next;
    return next;
  });
  const invoker: LambdaInvoker = { invoke };
  return {
    invoke,
    client: new LambdaVendorSupplyClient(invoker, {
      functionName: 'aps1dev-carish-vendor-dev-getCapacityCommitmentSupply',
      timeoutMs: 1_000,
      maxAttempts: 3,
      backoffMs: 1,
    }),
  };
}

const ok = (items: unknown[]) => ({ payload: JSON.stringify({ data: { items } }) });

describe('Vendor supply client', () => {
  it('returns typed supply and passes the correlation id', async () => {
    const supply = buildSupply();
    const { client: vendor, invoke } = client([ok([{ commitmentId: 'commitment-1', schemaVersion: 2, supply, legacy: {} }])]);
    await expect(vendor.read({ capacityPoolId: 'pool-1' }, 'corr-1')).resolves.toEqual([
      { commitmentId: 'commitment-1', schemaVersion: 2, supply },
    ]);
    expect(invoke).toHaveBeenCalledWith(
      'aps1dev-carish-vendor-dev-getCapacityCommitmentSupply',
      { capacityPoolId: 'pool-1', correlationId: 'corr-1' },
      1_000,
    );
  });

  it('distinguishes a missing commitment (empty) from an upstream failure', async () => {
    const { client: vendor } = client([ok([])]);
    await expect(vendor.read({ commitmentId: 'commitment-x' })).resolves.toEqual([]);
  });

  it('retries transient failures and then reports the dependency unavailable', async () => {
    const timeout = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const { client: vendor, invoke } = client([
      timeout,
      { functionError: 'Unhandled', payload: '{}' },
      { payload: JSON.stringify({ error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'ddb', statusCode: 502 } }) },
    ]);
    await expect(vendor.read({ vendorId: 'vendor-1' })).rejects.toBeInstanceOf(VendorSupplyUnavailableError);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('recovers when a retry succeeds', async () => {
    const { client: vendor } = client([new Error('socket hang up'), ok([])]);
    await expect(vendor.read({ vendorId: 'vendor-1' })).resolves.toEqual([]);
  });

  it('fails fast on contract violations', async () => {
    const wrongPool = buildSupply({ capacityPoolId: 'pool-2' });
    for (const response of [
      { payload: 'not json' },
      ok([{ commitmentId: 'c', schemaVersion: 2, supply: { bad: true } }]),
      { payload: JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'bad', statusCode: 400 } }) },
      ok([{ commitmentId: 'commitment-1', schemaVersion: 2, supply: wrongPool }]),
    ]) {
      const { client: vendor, invoke } = client([response]);
      await expect(vendor.read({ capacityPoolId: 'pool-1' })).rejects.toBeInstanceOf(VendorSupplyContractError);
      expect(invoke).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects a response for a different commitment version', async () => {
    const { client: vendor } = client([ok([{ commitmentId: 'commitment-1', schemaVersion: 2, supply: buildSupply({ commitmentVersion: 3 }) }])]);
    await expect(vendor.read({ commitmentId: 'commitment-1', commitmentVersion: 2 })).rejects.toBeInstanceOf(
      VendorSupplyContractError,
    );
  });

  it('is unavailable when the function name is not configured', async () => {
    const vendor = new LambdaVendorSupplyClient({ invoke: jest.fn() }, { functionName: ' ', timeoutMs: 1, maxAttempts: 1, backoffMs: 1 });
    await expect(vendor.read({ vendorId: 'vendor-1' })).rejects.toBeInstanceOf(VendorSupplyUnavailableError);
  });
});
