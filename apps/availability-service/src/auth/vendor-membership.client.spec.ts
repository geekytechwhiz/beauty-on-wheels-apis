import {
  LambdaVendorMembershipResolver,
  VendorMembershipMisconfiguredError,
  VendorMembershipUnavailableError,
} from './vendor-membership.client';

function invoker(result: { functionError?: string; payload: string } | Error) {
  return {
    invoke: jest.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    }),
  };
}

describe('LambdaVendorMembershipResolver', () => {
  it('returns the membership Vendor reports for the user', async () => {
    const lambda = invoker({ payload: JSON.stringify({ data: { role: 'owner', vendorId: 'vendor-1', active: true } }) });
    const resolver = new LambdaVendorMembershipResolver(lambda, 'vendor-dev-getOperationalAccess');
    await expect(resolver.resolve('user-1')).resolves.toEqual({ role: 'owner', vendorId: 'vendor-1', active: true });
    expect(lambda.invoke).toHaveBeenCalledWith('vendor-dev-getOperationalAccess', { userId: 'user-1' }, 3000);
  });

  it('fails closed on invocation errors, function errors, error payloads and malformed data', async () => {
    for (const result of [
      new Error('timeout'),
      { functionError: 'Unhandled', payload: '{}' },
      { payload: JSON.stringify({ error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'down', statusCode: 503 } }) },
      { payload: JSON.stringify({ data: { role: 'superuser', active: true } }) },
      { payload: 'not-json' },
    ]) {
      await expect(new LambdaVendorMembershipResolver(invoker(result), 'fn').resolve('user-1')).rejects.toBeInstanceOf(
        VendorMembershipUnavailableError,
      );
    }
  });

  it('reports missing configuration and IAM denial as misconfiguration', async () => {
    await expect(new LambdaVendorMembershipResolver(invoker({ payload: '{}' }), '').resolve('user-1')).rejects.toBeInstanceOf(
      VendorMembershipMisconfiguredError,
    );
    const denied = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
    await expect(new LambdaVendorMembershipResolver(invoker(denied), 'fn').resolve('user-1')).rejects.toBeInstanceOf(
      VendorMembershipMisconfiguredError,
    );
  });
});
