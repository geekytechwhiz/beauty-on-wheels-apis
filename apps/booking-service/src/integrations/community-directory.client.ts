import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

import { env } from '../configs/env.config';
import { CommunityLabel } from '../domain/staff-assigned-work';
import { BookingError } from '../errors';

export interface CommunityDirectoryGateway {
  /** Labels for active communities. Unknown and inactive ids are left out. */
  listCommunities(communityIds: readonly string[]): Promise<CommunityLabel[]>;
}

/** Vendor Service accepts at most 25 ids per call. */
const MAX_IDS = 25;

export class LambdaCommunityDirectoryGateway implements CommunityDirectoryGateway {
  constructor(private readonly lambda: LambdaClient = new LambdaClient({})) {}

  async listCommunities(communityIds: readonly string[]): Promise<CommunityLabel[]> {
    const functionName = env.VENDOR_COMMUNITY_DIRECTORY_FUNCTION.trim();
    if (!functionName) throw unavailable('VENDOR_COMMUNITY_DIRECTORY_FUNCTION is not configured');
    const ids = [...new Set(communityIds)];
    const pages: string[][] = [];
    for (let index = 0; index < ids.length; index += MAX_IDS) pages.push(ids.slice(index, index + MAX_IDS));
    return (await Promise.all(pages.map((page) => this.read(functionName, page)))).flat();
  }

  private async read(functionName: string, communityIds: string[]): Promise<CommunityLabel[]> {
    // Lambda invoke, not DynamoDB.
    // eslint-disable-next-line mvrx/no-direct-dynamodb
    const output = await this.lambda.send(new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'RequestResponse',
      Payload: Buffer.from(JSON.stringify({ communityIds })),
    }));
    if (output.FunctionError || !output.Payload) {
      throw unavailable('Vendor Service failed while reading communities');
    }
    return parseCommunityLabels(JSON.parse(Buffer.from(output.Payload).toString('utf8')));
  }
}

export function parseCommunityLabels(payload: unknown): CommunityLabel[] {
  const communities = asRecord(asRecord(payload).data).communities;
  if (!Array.isArray(communities)) {
    throw unavailable('Vendor Service did not return community names');
  }
  return communities.flatMap((entry) => {
    const row = asRecord(entry);
    const communityId = text(row.communityId);
    const name = text(row.name);
    if (!communityId || !name) return [];
    const locality = text(row.locality);
    const city = text(row.city);
    return [{ communityId, name, ...(locality ? { locality } : {}), ...(city ? { city } : {}) }];
  });
}

function unavailable(message: string): BookingError {
  return new BookingError('DEPENDENCY_UNAVAILABLE', message, 502, undefined, true);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

let gateway: CommunityDirectoryGateway | undefined;

export function getCommunityDirectoryGateway(): CommunityDirectoryGateway {
  if (!gateway) gateway = new LambdaCommunityDirectoryGateway();
  return gateway;
}
