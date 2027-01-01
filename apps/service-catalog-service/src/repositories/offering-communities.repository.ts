import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { CatalogWrite, toTransactPuts } from '../domain/offering-community';
import { CatalogKeyBuilder } from '../utils/constants/catalog-key-builder';
import {
  OfferingCommunityEntity,
  ServiceCreateIdempotencyEntity,
} from '../utils/types/catalog-domain.types';

export class OfferingCommunitiesRepository extends BaseRepository {
  public getTableName(): string {
    return env.DYNAMODB_TABLE_NAME;
  }

  /**
   * One TransactWrite. Callers must not chunk this list.
   * Discovery projections are written afterwards.
   */
  async commitWrites(writes: readonly CatalogWrite[]): Promise<void> {
    await this.transactWrite({
      TransactItems: toTransactPuts(this.getTableName(), writes) as never,
    });
  }

  async getIdempotency(
    vendorId: string,
    idempotencyKey: string,
  ): Promise<ServiceCreateIdempotencyEntity | null> {
    const item = await this.get<ServiceCreateIdempotencyEntity>(this.getTableName(), {
      PK: CatalogKeyBuilder.vendorPk(vendorId),
      SK: CatalogKeyBuilder.serviceIdempotencySk(idempotencyKey),
    }, { consistent: true });
    return item?.entityType === 'ServiceCreateIdempotency' ? item : null;
  }

  async listByService(serviceId: string, consistent = false): Promise<OfferingCommunityEntity[]> {
    const items = await this.query<OfferingCommunityEntity>({
      TableName: this.getTableName(),
      KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
      ExpressionAttributeNames: { '#pk': 'PK', '#sk': 'SK' },
      ExpressionAttributeValues: {
        ':pk': CatalogKeyBuilder.serviceLookupPk(serviceId),
        ':prefix': CatalogKeyBuilder.offeringCommunityPrefix(),
      },
      ConsistentRead: consistent,
    });
    return items.filter((item) => item.entityType === 'OfferingCommunity');
  }
}

let repository: OfferingCommunitiesRepository | undefined;

export function getOfferingCommunitiesRepository(): OfferingCommunitiesRepository {
  if (!repository) {
    repository = new OfferingCommunitiesRepository();
  }
  return repository;
}
