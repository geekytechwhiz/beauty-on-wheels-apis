const getOverview = jest.fn();
const getCalendar = jest.fn();
jest.mock('../capacity-inventory/services/capacity-overview.service', () => ({
  getCapacityOverviewService: () => ({ getOverview, getCalendar }),
}));

import type { APIGatewayProxyEvent, Context } from 'aws-lambda';

import { handleCapacityAdmin } from './capacity-admin';

function call(resource: string, role: string | undefined, query: Record<string, string> = {}, path: Record<string, string> = {}) {
  const event = {
    httpMethod: 'GET',
    resource,
    path: resource,
    headers: {},
    multiValueHeaders: {},
    pathParameters: path,
    queryStringParameters: query,
    requestContext: { requestId: 'r-1', ...(role ? { authorizer: { userId: 'u-1', identityId: 'i-1', roles: JSON.stringify([role]) } } : {}) },
    body: null,
  } as unknown as APIGatewayProxyEvent;
  return (handleCapacityAdmin as unknown as (event: APIGatewayProxyEvent, context: Context) => Promise<{ statusCode: number; body: string }>)(event, {} as Context);
}

describe('capacity admin routes', () => {
  beforeEach(() => jest.resetAllMocks());

  it('serves administrators only', async () => {
    getOverview.mockResolvedValue({ pools: [] });
    expect((await call('/capacity/overview', undefined, { vendorId: 'v-1' })).statusCode).toBe(401);
    expect((await call('/capacity/overview', 'VENDOR', { vendorId: 'v-1' })).statusCode).toBe(403);
    expect(getOverview).not.toHaveBeenCalled();
    const response = await call('/capacity/overview', 'ADMIN', { vendorId: 'v-1', fromDate: '2027-01-04' });
    expect(response.statusCode).toBe(200);
    expect(getOverview).toHaveBeenCalledWith(expect.objectContaining({ vendorId: 'v-1', fromDate: '2027-01-04' }));
  });

  it('takes the pool from the path and refuses unknown routes', async () => {
    getCalendar.mockResolvedValue({ dates: [] });
    await call('/capacity/pools/{capacityPoolId}/calendar', 'ADMIN', {}, { capacityPoolId: 'pool-1' });
    expect(getCalendar).toHaveBeenCalledWith(expect.objectContaining({ capacityPoolId: 'pool-1' }));
    expect((await call('/capacity/other', 'ADMIN')).statusCode).toBe(404);
  });
});
