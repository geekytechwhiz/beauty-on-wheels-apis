import { env } from '../configs/env.config';
import { LambdaOfferingAvailability } from './availability-bookable.client';

describe('LambdaOfferingAvailability', () => {
  const previous = env.AVAILABILITY_BOOKABLE_FUNCTION;

  afterEach(() => {
    env.AVAILABILITY_BOOKABLE_FUNCTION = previous;
  });

  it.each(['', '   '])('fails explicitly without invoking when the function name is %j', async (value) => {
    env.AVAILABILITY_BOOKABLE_FUNCTION = value;
    const lambda = { send: jest.fn() };
    const client = new LambdaOfferingAvailability(lambda as never);
    await expect(
      client.findBookable({ offerings: [] } as never),
    ).rejects.toMatchObject({ code: 'AVAILABILITY_FILTER_UNAVAILABLE' });
    expect(lambda.send).not.toHaveBeenCalled();
  });

  it('invokes the configured availability function name', async () => {
    env.AVAILABILITY_BOOKABLE_FUNCTION = 'aps1dev-availability-api-dev-findBookableOfferings';
    const lambda = {
      send: jest.fn().mockResolvedValue({
        Payload: Buffer.from(JSON.stringify({ keys: ['o-1'] })),
      }),
    };
    const client = new LambdaOfferingAvailability(lambda as never);
    await expect(client.findBookable({ offerings: [] } as never)).resolves.toEqual(new Set(['o-1']));
    expect(lambda.send.mock.calls[0][0].input.FunctionName).toBe(
      'aps1dev-availability-api-dev-findBookableOfferings',
    );
  });
});
