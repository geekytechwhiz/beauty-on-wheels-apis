import { BookingError } from '../errors';
import { readDispatchCustomers } from './dispatch-customers';

describe('readDispatchCustomers', () => {
  it('reads each customer once, with the token of the caller', async () => {
    const getProfile = jest.fn().mockResolvedValue({
      communityIds: [],
      firstName: 'Test',
      lastName: 'Customer',
      phone: '+919000000001',
    });
    const result = await readDispatchCustomers(['c-1', 'c-1', 'c-2'], { getProfile }, 'Bearer token');

    expect(getProfile).toHaveBeenCalledTimes(2);
    expect(getProfile).toHaveBeenCalledWith('c-1', 'Bearer token');
    expect(result.get('c-1')).toEqual({
      customerId: 'c-1',
      profile: 'found',
      name: 'Test Customer',
      phone: '+919000000001',
    });
  });

  it('keeps a missing profile apart from a service that does not answer', async () => {
    const getProfile = jest
      .fn()
      .mockRejectedValueOnce(new BookingError('NOT_FOUND', 'Customer profile not found', 404))
      .mockRejectedValueOnce(new BookingError('DEPENDENCY_UNAVAILABLE', 'No answer', 502));
    const result = await readDispatchCustomers(['c-1', 'c-2'], { getProfile }, undefined);

    expect(result.get('c-1')).toEqual({ customerId: 'c-1', profile: 'notFound' });
    expect(result.get('c-2')).toEqual({ customerId: 'c-2', profile: 'unavailable' });
  });

  it('starts at most ten reads at once and none after the time budget', async () => {
    let clock = 0;
    let running = 0;
    let highest = 0;
    const getProfile = jest.fn(async () => {
      running += 1;
      highest = Math.max(highest, running);
      await Promise.resolve();
      running -= 1;
      clock = 7000;
      return { communityIds: [] };
    });
    const ids = Array.from({ length: 30 }, (_, index) => `c-${index}`);
    const result = await readDispatchCustomers(ids, { getProfile }, undefined, () => clock);

    expect(highest).toBe(10);
    expect(getProfile).toHaveBeenCalledTimes(10);
    expect(result.get('c-29')).toEqual({ customerId: 'c-29', profile: 'unavailable' });
  });
});
