import '../testing/capacity-test-env.test-helper';

import { createCapacityTestStore } from '../testing/capacity-store.test-helper';
import {
  assessCapacitySupplyChange,
  getCapacityGenerationStatus,
  getCapacityInventoryConflicts,
  getCapacityPoolInventory,
  getCommunityCapacityPools,
} from './capacity-internal';

const store = createCapacityTestStore();

beforeEach(() => store.reset());
afterAll(() => store.teardown());

describe('internal capacity APIs', () => {
  it('refuse API Gateway shaped events (IAM invoke only)', async () => {
    const response = await getCapacityPoolInventory({
      requestContext: { http: { method: 'GET' } },
      capacityPoolId: 'pool-1',
    } as never);
    expect(response).toEqual({
      error: { code: 'FORBIDDEN', message: 'Internal capacity API is not HTTP-accessible', statusCode: 403 },
    });
  });

  it('return structured validation and not-found errors', async () => {
    expect(await getCommunityCapacityPools({})).toEqual({
      error: { code: 'VALIDATION_ERROR', message: 'communityId is required', statusCode: 400 },
    });
    expect(await getCapacityGenerationStatus({ capacityPoolId: 'missing' })).toEqual({
      error: { code: 'NOT_FOUND', message: 'Capacity pool not found', statusCode: 404 },
    });
    expect(await getCapacityInventoryConflicts({ cursor: 'not-a-cursor' })).toEqual({
      error: { code: 'VALIDATION_ERROR', message: 'Invalid pagination cursor', statusCode: 400 },
    });
    expect(await assessCapacitySupplyChange({ proposedSupply: { commitmentId: 'x' } })).toMatchObject({
      error: { code: 'VALIDATION_ERROR', statusCode: 400 },
    });
  });

  it('bounds inventory queries by date range', async () => {
    expect(
      await getCapacityPoolInventory({ capacityPoolId: 'pool-1', fromDate: '2027-01-01', toDate: '2027-12-31' }),
    ).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('return empty pages for unknown communities', async () => {
    expect(await getCommunityCapacityPools({ communityId: 'community-unknown' })).toEqual({ data: { items: [] } });
  });
});
