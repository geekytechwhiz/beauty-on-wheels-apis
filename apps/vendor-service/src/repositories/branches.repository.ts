import { BaseRepository } from '@api-hub/utils';
import { QueryCommandInput } from '@aws-sdk/lib-dynamodb';

import { env } from '../configs/env.config';
import { VendorBranchDdbItem } from '../types/repository.types';
import { VendorKeyBuilder } from '../utils/constants/vendor-key-builder';

export class BranchesRepository extends BaseRepository {
  constructor() {
    super();
  }

  public getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  async getBranch(
    vendorId: string,
    branchId: string,
  ): Promise<VendorBranchDdbItem | null> {
    return this.get<VendorBranchDdbItem>(this.getTableName(), {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.branchSk(branchId),
    });
  }

  async listBranches(vendorId: string): Promise<VendorBranchDdbItem[]> {
    const queryParams: QueryCommandInput = {
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.vendorPk(vendorId),
        ':skPrefix': VendorKeyBuilder.branchSkPrefix(),
      },
    };

    return this.query<VendorBranchDdbItem>(queryParams);
  }
}

let repository: BranchesRepository;

export function getBranchesRepository() {
  if (!repository) {
    repository = new BranchesRepository();
  }

  return repository;
}
