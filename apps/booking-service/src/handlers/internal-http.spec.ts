import { INTERNAL_SERVICE_PRINCIPAL } from '@api-hub/authentication-core';
import type { LambdaRequest } from '@api-hub/utils';

import { buildPartnerManagerReadEvent, handlePartnerManagerRead } from './internal-http';
import { getPartnerManagerReadService } from '../services/partner-manager-read.service';

jest.mock('../services/partner-manager-read.service', () => ({
  getPartnerManagerReadService: jest.fn(),
}));

jest.mock('@api-hub/middleware', () => ({
  withApiHandler: (_options: unknown, handler: (req: LambdaRequest) => Promise<unknown>) => handler,
}));

describe('handlePartnerManagerRead', () => {
  it('rejects non-internal callers', async () => {
    await expect(
      handlePartnerManagerRead({
        body: {},
        context: {
          authContext: {
            identityId: 'user-1',
            roles: ['VENDOR'],
            permissions: [],
            claims: {},
          },
        },
      } as LambdaRequest),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('delegates to PartnerManagerReadService for an internal principal', async () => {
    const read = jest.fn(async () => ({ timezone: 'Asia/Kolkata', days: [] }));
    (getPartnerManagerReadService as jest.Mock).mockReturnValue({ read });
    const body = { actor: { userId: 'u1', vendorId: 'v1' }, action: 'overview', query: {} };
    await expect(
      handlePartnerManagerRead({
        body,
        context: {
          authContext: {
            identityId: INTERNAL_SERVICE_PRINCIPAL,
            roles: ['INTERNAL'],
            permissions: [],
            claims: {},
          },
        },
      } as LambdaRequest),
    ).resolves.toEqual({ timezone: 'Asia/Kolkata', days: [] });
    expect(read).toHaveBeenCalledWith({ ...body, query: {} });
  });

  it('merges HTTP query-string date into nested query when body omits it', async () => {
    const read = jest.fn(async () => ({ date: '2026-12-04', items: [] }));
    (getPartnerManagerReadService as jest.Mock).mockReturnValue({ read });
    const body = {
      actor: { userId: 'u1', vendorId: 'v1', roles: ['manager'], permissions: [], correlationId: 'c-1' },
      action: 'work',
      query: { view: 'all', pageSize: 20 },
    };
    await handlePartnerManagerRead({
      body,
      params: { date: '2026-12-04' },
      context: {
        authContext: {
          identityId: INTERNAL_SERVICE_PRINCIPAL,
          roles: ['INTERNAL'],
          permissions: [],
          claims: {},
        },
      },
    } as LambdaRequest);
    expect(read).toHaveBeenCalledWith({
      ...body,
      query: { date: '2026-12-04', view: 'all', pageSize: 20 },
    });
  });

  it('keeps body.query.date authoritative over the URL query string', async () => {
    const read = jest.fn(async () => ({ date: '2026-11-13', items: [] }));
    (getPartnerManagerReadService as jest.Mock).mockReturnValue({ read });
    const body = {
      actor: { userId: 'u1', vendorId: 'v1', roles: ['manager'], permissions: [], correlationId: 'c-1' },
      action: 'work',
      query: { date: '2026-11-13', view: 'all' },
    };
    await handlePartnerManagerRead({
      body,
      params: { date: '2026-12-04' },
      context: {
        authContext: {
          identityId: INTERNAL_SERVICE_PRINCIPAL,
          roles: ['INTERNAL'],
          permissions: [],
          claims: {},
        },
      },
    } as LambdaRequest);
    expect(read).toHaveBeenCalledWith({
      ...body,
      query: { date: '2026-11-13', view: 'all' },
    });
  });
});

describe('buildPartnerManagerReadEvent', () => {
  it('fills nested query from request.params when body.query is absent', () => {
    expect(
      buildPartnerManagerReadEvent({
        body: { actor: { userId: 'u1' }, action: 'work' },
        params: { date: '2026-12-04', view: 'active' },
        context: {} as LambdaRequest['context'],
        event: {} as LambdaRequest['event'],
      }),
    ).toEqual({
      actor: { userId: 'u1' },
      action: 'work',
      query: { date: '2026-12-04', view: 'active' },
    });
  });
});
