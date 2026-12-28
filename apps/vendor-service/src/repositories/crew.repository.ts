import { BaseRepository } from '@api-hub/utils';
import { QueryCommandInput } from '@aws-sdk/lib-dynamodb';

import { civilDateInTimezone } from '@api-hub/event-platform';

import { env } from '../configs/env.config';
import { CAPACITY_BUSINESS_TIMEZONE } from '../domain/capacity-commitment';
import { withCurrentStaff } from '../domain/workforce';
import { CrewStatus } from '../types/api-types';
import { CrewDdbItem } from '../types/repository.types';
import { VendorKeyBuilder } from '../utils/constants/vendor-key-builder';

export interface CrewListQueryParams {
  vendorId: string;
  status?: CrewStatus;
  limit?: number;
  lastEvaluatedKey?: Record<string, unknown>;
}

export type CrewPageResult = {
  items: CrewDdbItem[];
  lastEvaluatedKey?: Record<string, unknown>;
};

/** `staffIds` as of today: planned joins and leaves take effect without a write. */
function asOfToday(item: CrewDdbItem): CrewDdbItem {
  return withCurrentStaff(item, civilDateInTimezone(new Date(), CAPACITY_BUSINESS_TIMEZONE));
}

/** Reads. Every team write goes through WorkforceRepository, which holds the vendor lock. */
export class CrewRepository extends BaseRepository {
  public getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  async getCrew(vendorId: string, crewId: string): Promise<CrewDdbItem | null> {
    const item = await this.get<CrewDdbItem>(this.getTableName(), {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.crewSk(crewId),
    });
    return item ? asOfToday(item) : null;
  }

  async listCrews(params: CrewListQueryParams): Promise<CrewPageResult> {
    const queryParams: QueryCommandInput = {
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.vendorPk(params.vendorId),
        ':skPrefix': VendorKeyBuilder.crewSkPrefix(),
      },
      Limit: params.limit,
      ExclusiveStartKey: params.lastEvaluatedKey,
    };

    if (params.status) {
      queryParams.FilterExpression = '#status = :status';
      queryParams.ExpressionAttributeNames = { '#status': 'status' };
      queryParams.ExpressionAttributeValues = {
        ...queryParams.ExpressionAttributeValues,
        ':status': params.status,
      };
    }

    const page = await this.queryPage<CrewDdbItem>(queryParams);
    return { ...page, items: page.items.map(asOfToday) };
  }

  async listAllCrews(vendorId: string): Promise<CrewDdbItem[]> {
    const items = await this.queryAll<CrewDdbItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.vendorPk(vendorId),
        ':skPrefix': VendorKeyBuilder.crewSkPrefix(),
      },
    });
    return items.map(asOfToday);
  }
}

let repository: CrewRepository;

export function getCrewRepository() {
  if (!repository) {
    repository = new CrewRepository();
  }
  return repository;
}
