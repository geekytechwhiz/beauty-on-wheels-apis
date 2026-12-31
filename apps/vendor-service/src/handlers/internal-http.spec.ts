import { INTERNAL_SERVICE_PRINCIPAL } from '@api-hub/authentication-core';
import type { LambdaRequest } from '@api-hub/utils';

import { handleGetNotificationRecipients, handleGetOperationalAccess, handlePartnerManagerRead } from './internal-http';
import { getNotificationRecipients, getOperationalAccess, partnerManagerRead } from './internal';

jest.mock('./internal', () => ({
  getNotificationRecipients: jest.fn(),
  getOperationalAccess: jest.fn(),
  partnerManagerRead: jest.fn(),
}));

jest.mock('@api-hub/middleware', () => ({
  withApiHandler: (_options: unknown, handler: (req: LambdaRequest) => Promise<unknown>) => handler,
}));

function requestWith(authContext: Record<string, unknown> | undefined, body: unknown = {}): LambdaRequest {
  return { body, context: { authContext } } as unknown as LambdaRequest;
}

const vendorUser = { identityId: 'user-1', userId: 'user-1', roles: ['VENDOR'], permissions: [], claims: {} };
const adminUser = { identityId: 'admin-1', userId: 'admin-1', roles: ['ADMIN'], permissions: [], claims: {} };
const internal = { identityId: INTERNAL_SERVICE_PRINCIPAL, roles: ['INTERNAL'], permissions: [], claims: {} };

describe('vendor internal HTTP adapters', () => {
  beforeEach(() => {
    (getOperationalAccess as jest.Mock).mockReset().mockResolvedValue({ data: { role: 'owner', vendorId: 'v1', active: true } });
    (partnerManagerRead as jest.Mock).mockReset().mockResolvedValue({ data: { sourceAsOf: 'now' } });
  });

  it.each([
    ['a vendor user', vendorUser],
    ['a platform admin user token', adminUser],
    ['an unauthenticated request', undefined],
  ])('rejects %s on every internal route', async (_label, auth) => {
    await expect(handleGetNotificationRecipients(requestWith(auth, { vendorId: 'v1' }))).rejects.toMatchObject({ statusCode: 403 });
    expect(getNotificationRecipients).not.toHaveBeenCalled();
    await expect(handleGetOperationalAccess(requestWith(auth, { userId: 'user-1' }))).rejects.toMatchObject({ statusCode: 403 });
    await expect(handlePartnerManagerRead(requestWith(auth))).rejects.toMatchObject({ statusCode: 403 });
    expect(getOperationalAccess).not.toHaveBeenCalled();
    expect(partnerManagerRead).not.toHaveBeenCalled();
  });

  it('delegates for the internal service principal', async () => {
    await expect(handleGetOperationalAccess(requestWith(internal, { userId: 'user-1' }))).resolves.toEqual({
      role: 'owner',
      vendorId: 'v1',
      active: true,
    });
    await expect(handlePartnerManagerRead(requestWith(internal))).resolves.toEqual({ sourceAsOf: 'now' });
  });
});
