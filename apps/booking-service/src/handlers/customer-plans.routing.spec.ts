const service = {
  create: jest.fn(async () => ({ planId: 'plan-1' })),
  createQuote: jest.fn(async () => ({ quoteId: 'QT-1' })),
  get: jest.fn(async () => ({ planId: 'plan-1' })),
  update: jest.fn(async () => ({ planId: 'plan-1', status: 'CANCELLED' })),
  disableAutoRenew: jest.fn(async () => ({ planId: 'plan-1', autoRenew: false })),
};
jest.mock('../services/customer-plans.service', () => ({ getCustomerPlansService: () => service }));

import { handleGetCustomerPlan, handlePostCustomerPlan } from './customer-plans';

const event = (resource: string, httpMethod: string) => ({
  resource, path: resource, httpMethod, headers: { 'Content-Type': 'application/json' }, body: '{}', requestContext: { requestId: 'r-1' }, queryStringParameters: null, pathParameters: { planId: 'plan-1' },
}) as never;
const context = { awsRequestId: 'aws-1' } as never;

beforeEach(() => jest.clearAllMocks());

describe('routes that share a Lambda', () => {
  it.each([
    ['/customer-plans', 'POST', handlePostCustomerPlan, 'create'],
    ['/customer-plans/quotes', 'POST', handlePostCustomerPlan, 'createQuote'],
    ['/customer-plans/{planId}', 'GET', handleGetCustomerPlan, 'get'],
    ['/customer-plans/{planId}', 'PATCH', handleGetCustomerPlan, 'update'],
    ['/customer-plans/{planId}/auto-renew/disable', 'POST', handleGetCustomerPlan, 'disableAutoRenew'],
  ] as const)('%s %s reaches only its own operation', async (resource, method, handler, operation) => {
    const response = (await handler(event(resource, method), context)) as { statusCode: number };
    expect(response.statusCode).toBeLessThan(300);
    const called = Object.entries(service).filter(([, mock]) => mock.mock.calls.length > 0).map(([name]) => name);
    expect(called).toEqual([operation]);
  });
});
