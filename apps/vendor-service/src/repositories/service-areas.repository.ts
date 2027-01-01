import { BaseRepository } from '@api-hub/utils';
import { QueryCommandInput } from '@aws-sdk/lib-dynamodb';

import { env } from '../configs/env.config';
import { ServiceAreaDdbItem } from '../types/repository.types';
import { VendorKeyBuilder } from '../utils/constants/vendor-key-builder';

export class ServiceAreasRepository extends BaseRepository {
  constructor() {
    super();
  }

  public getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  async listServiceAreas(vendorId: string): Promise<ServiceAreaDdbItem[]> {
    const queryParams: QueryCommandInput = {
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.vendorPk(vendorId),
        ':skPrefix': VendorKeyBuilder.serviceAreaSkPrefix(),
      },
    };

    return this.query<ServiceAreaDdbItem>(queryParams);
  }
}

let repository: ServiceAreasRepository;

export function getServiceAreasRepository() {
  if (!repository) {
    repository = new ServiceAreasRepository();
  }

  return repository;
}
