import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { CatalogKeyBuilder } from '../utils/constants/catalog-key-builder';
import { OfferingEntity } from '../utils/types/catalog-domain.types';
import { vendorCatalogQuery } from './vendor-index-query';

const TABLE = () => env.DYNAMODB_TABLE_NAME;

export class CatalogOfferingsRepository extends BaseRepository {
  public getTableName() {
    return TABLE();
  }

  async findById(
    offeringId: string,
    consistent = false,
  ): Promise<OfferingEntity | null> {
    return this.get<OfferingEntity>(
      TABLE(),
      {
        PK: CatalogKeyBuilder.offeringPk(offeringId),
        SK: CatalogKeyBuilder.offeringSk(),
      },
      { consistent },
    );
  }

  async listByVendor(
    vendorId: string,
    params?: {
      status?: string;
      activeOnly?: boolean;
      limit?: number;
      lastEvaluatedKey?: Record<string, unknown>;
    },
  ): Promise<{ items: OfferingEntity[]; lastEvaluatedKey?: Record<string, unknown> }> {
    const extraFilters: string[] = [];
    const extraNames: Record<string, string> = {};
    const extraValues: Record<string, unknown> = {};
    if (params?.status) {
      extraNames['#status'] = 'status';
      extraValues[':status'] = params.status;
      extraFilters.push('#status = :status');
    }
    return this.queryPage<OfferingEntity>(vendorCatalogQuery({
      tableName: TABLE(),
      vendorId,
      sortKeyPrefix: CatalogKeyBuilder.vendorOfferingPrefix(),
      entityType: 'OFFERING',
      activeOnly: params?.activeOnly,
      extraFilters,
      extraNames,
      extraValues,
      limit: params?.limit,
      lastEvaluatedKey: params?.lastEvaluatedKey,
    }));
  }
}

let repository: CatalogOfferingsRepository | undefined;

export function getCatalogOfferingsRepository(): CatalogOfferingsRepository {
  if (!repository) {
    repository = new CatalogOfferingsRepository();
  }
  return repository;
}
