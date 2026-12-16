import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

import { env } from '../configs/env.config';
import { LambdaCommunityDirectoryGateway, parseCommunityLabels } from './community-directory.client';

describe('community directory client', () => {
  const original = env.VENDOR_COMMUNITY_DIRECTORY_FUNCTION;
  afterEach(() => {
    env.VENDOR_COMMUNITY_DIRECTORY_FUNCTION = original;
  });

  it('asks for unique ids in pages of 25', async () => {
    env.VENDOR_COMMUNITY_DIRECTORY_FUNCTION = 'lookup';
    const send = jest.fn().mockImplementation(async (command: InvokeCommand) => {
      const { communityIds } = JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString('utf8'));
      return {
        Payload: Buffer.from(JSON.stringify({
          data: { communities: communityIds.map((communityId: string) => ({ communityId, name: `Name ${communityId}` })) },
        })),
      };
    });
    const gateway = new LambdaCommunityDirectoryGateway({ send } as unknown as LambdaClient);
    const ids = Array.from({ length: 26 }, (_, index) => `c-${index}`);
    await expect(gateway.listCommunities([...ids, 'c-0'])).resolves.toHaveLength(26);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('drops rows without a name and rejects an error envelope', () => {
    expect(parseCommunityLabels({
      data: { communities: [{ communityId: 'c-1', name: 'Olive', locality: 'Kakkanad' }, { communityId: 'c-2', name: ' ' }] },
    })).toEqual([{ communityId: 'c-1', name: 'Olive', locality: 'Kakkanad' }]);
    expect(() => parseCommunityLabels({ error: { code: 'X' } })).toThrow();
  });
});
