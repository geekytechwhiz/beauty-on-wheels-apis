import { BaseRepository } from '@api-hub/utils';
import { QueryCommandInput } from '@aws-sdk/lib-dynamodb';

import { env } from '../configs/env.config';
import { OperationalStatus, VendorStatus } from '../types/api-types';
import {
  VendorAddressDdbItem,
  VendorBankDdbItem,
  VendorChildDdbItem,
  VendorCommunityDdbItem,
  VendorDdbItem,
  VendorIndicativeCapacityDdbItem,
  VendorOperatingPreferencesDdbItem,
  VendorOwnerDdbItem,
  VendorOwnershipDdbItem,
  VendorStatusHistoryDdbItem,
} from '../types/repository.types';
import {
  GSI1_INDEX,
  GSI2_INDEX,
  VENDOR_OWNER_ENTITY_TYPE,
  VendorKeyBuilder,
} from '../utils/constants/vendor-key-builder';
import { VendorsMapper } from '../mappers/vendors.mapper';

export interface VendorListQueryParams {
  status?: VendorStatus;
  operationalStatus?: OperationalStatus;
  limit?: number;
  lastEvaluatedKey?: Record<string, unknown>;
}

export interface VendorCityListQueryParams {
  city: string;
  postalCode?: string;
  limit?: number;
  lastEvaluatedKey?: Record<string, unknown>;
}

export interface VendorPostalListQueryParams {
  postalCode: string;
  limit?: number;
  lastEvaluatedKey?: Record<string, unknown>;
}

export type VendorPageResult = {
  items: VendorDdbItem[];
  lastEvaluatedKey?: Record<string, unknown>;
};

export class VendorsRepository extends BaseRepository {
  constructor() {
    super();
  }

  public getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  async createVendor(
    profile: VendorDdbItem,
    additional: Array<Record<string, unknown>> = [],
  ): Promise<void> {
    const items = [VendorsMapper.withDiscoveryKeys(profile), ...additional];
    if (items.length > 25) {
      throw new Error('Vendor create transaction exceeds 25 items');
    }
    await this.transactWrite({
      TransactItems: items.map((item) => ({
        Put: {
          TableName: this.getTableName(),
          Item: item,
          ConditionExpression:
            'attribute_not_exists(PK) AND attribute_not_exists(SK)',
        },
      })),
    });
  }

  async putIfAbsent(item: Record<string, unknown>): Promise<void> {
    await this.put(
      this.getTableName(),
      item,
      'attribute_not_exists(PK) AND attribute_not_exists(SK)',
    );
  }

  async getOperatingPreferences(
    vendorId: string,
  ): Promise<VendorOperatingPreferencesDdbItem | null> {
    return this.get<VendorOperatingPreferencesDdbItem>(
      this.getTableName(),
      {
        PK: VendorKeyBuilder.vendorPk(vendorId),
        SK: VendorKeyBuilder.operatingPreferencesSk(),
      },
      { consistent: true },
    );
  }

  /** Replaces one child item. The condition check refuses the write when the vendor profile is gone. */
  async replaceVendorChild(
    vendorId: string,
    item: Record<string, unknown>,
  ): Promise<void> {
    await this.transactWrite({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: this.getTableName(),
            Key: {
              PK: VendorKeyBuilder.vendorPk(vendorId),
              SK: VendorKeyBuilder.vendorSk(),
            },
            ConditionExpression:
              'attribute_exists(PK) AND attribute_exists(SK)',
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: item,
          },
        },
      ],
    });
  }

  async putOperatingPreferences(
    item: VendorOperatingPreferencesDdbItem,
  ): Promise<void> {
    await this.replaceVendorChild(
      item.vendorId,
      item as unknown as Record<string, unknown>,
    );
  }

  async getIndicativeCapacity(
    vendorId: string,
  ): Promise<VendorIndicativeCapacityDdbItem | null> {
    return this.get<VendorIndicativeCapacityDdbItem>(
      this.getTableName(),
      {
        PK: VendorKeyBuilder.vendorPk(vendorId),
        SK: VendorKeyBuilder.indicativeCapacitySk(),
      },
      { consistent: true },
    );
  }

  async getVendorById(vendorId: string): Promise<VendorDdbItem | null> {
    return this.get<VendorDdbItem>(this.getTableName(), {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.vendorSk(),
    });
  }

  async getOwner(vendorId: string): Promise<VendorOwnerDdbItem | null> {
    return this.get<VendorOwnerDdbItem>(this.getTableName(), {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.ownerSk(),
    });
  }

  async getVendorByOwnerUserId(userId: string): Promise<VendorDdbItem | null> {
    const vendorId = await this.getOwnershipVendorId(userId);
    return vendorId ? this.getVendorById(vendorId) : null;
  }

  async getAddress(vendorId: string): Promise<VendorAddressDdbItem | null> {
    return this.get<VendorAddressDdbItem>(this.getTableName(), {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.addressSk(),
    });
  }

  async getBank(vendorId: string): Promise<VendorBankDdbItem | null> {
    return this.get<VendorBankDdbItem>(this.getTableName(), {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.bankSk(),
    });
  }

  async getVendorIdByOwnerUserId(userId: string): Promise<string | null> {
    const owners = await this.listOwnersByUserId(userId);
    return owners[0]?.vendorId ?? null;
  }

  async listOwnersByUserId(userId: string): Promise<VendorOwnerDdbItem[]> {
    const items = await this.queryAll<VendorOwnerDdbItem>({
      TableName: this.getTableName(),
      IndexName: GSI1_INDEX,
      KeyConditionExpression:
        'GSI1PK = :gsi1pk AND begins_with(GSI1SK, :gsi1skPrefix)',
      ExpressionAttributeValues: {
        ':gsi1pk': VendorKeyBuilder.ownerGsi1Pk(userId),
        ':gsi1skPrefix': VendorKeyBuilder.ownerGsi1SkPrefix(),
      },
    });

    return items.filter(
      (item) => item.entityType === VENDOR_OWNER_ENTITY_TYPE && item.vendorId,
    );
  }

  async getOwnershipVendorId(userId: string): Promise<string | null> {
    const item = await this.get<VendorOwnershipDdbItem>(this.getTableName(), {
      PK: VendorKeyBuilder.ownershipPk(userId),
      SK: VendorKeyBuilder.ownershipSk(),
    });
    return item?.vendorId ?? null;
  }

  /** Identity writes USER#<userId> / ROLE#VENDOR with the vendorId as the last provisioning step. */
  async getIdentityVendorRoleVendorId(userId: string): Promise<string | null> {
    if (!env.IDENTITY_TABLE) {
      return null;
    }
    const item = await this.get<{ vendorId?: string }>(env.IDENTITY_TABLE, {
      PK: `USER#${userId}`,
      SK: 'ROLE#VENDOR',
    });
    return item?.vendorId?.trim() || null;
  }

  async putOwnershipIfAbsent(item: VendorOwnershipDdbItem): Promise<void> {
    await this.put(
      this.getTableName(),
      item,
      'attribute_not_exists(PK) AND attribute_not_exists(SK)',
    );
  }

  async queryVendorItems(vendorId: string): Promise<VendorChildDdbItem[]> {
    return this.queryAll<VendorChildDdbItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.vendorPk(vendorId),
      },
    });
  }

  async updateVendor(item: VendorDdbItem): Promise<void> {
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: VendorsMapper.withDiscoveryKeys(item),
            ConditionExpression:
              'attribute_exists(PK) AND attribute_exists(SK)',
          },
        },
      ],
    });
  }

  async putSection(
    profile: VendorDdbItem,
    sectionItems: Array<Record<string, unknown>> = [],
    expectedRevision?: number,
  ): Promise<void> {
    const transactItems: Array<Record<string, unknown>> = [
      {
        Put: {
          TableName: this.getTableName(),
          Item: VendorsMapper.withDiscoveryKeys(profile),
          ConditionExpression:
            expectedRevision === undefined
              ? 'attribute_exists(PK) AND attribute_exists(SK)'
              : 'attribute_exists(PK) AND attribute_exists(SK) AND (#revision = :expectedRevision OR attribute_not_exists(#revision))',
          ...(expectedRevision === undefined
            ? {}
            : {
                ExpressionAttributeNames: { '#revision': 'revision' },
                ExpressionAttributeValues: {
                  ':expectedRevision': expectedRevision,
                },
              }),
        },
      },
      ...sectionItems.map((sectionItem) => ({
        Put: {
          TableName: this.getTableName(),
          Item: sectionItem,
        },
      })),
    ];

    await this.transactWrite({
      TransactItems: transactItems as never,
    });
  }

  async listVendors(
    params: VendorListQueryParams = {},
  ): Promise<VendorPageResult> {
    const queryParams: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: GSI1_INDEX,
      Limit: params.limit,
      ExclusiveStartKey: params.lastEvaluatedKey,
    };

    if (params.status && params.operationalStatus) {
      queryParams.KeyConditionExpression =
        'GSI1PK = :gsi1pk AND begins_with(GSI1SK, :gsi1skPrefix)';
      queryParams.ExpressionAttributeValues = {
        ':gsi1pk': VendorKeyBuilder.gsi1Pk(),
        ':gsi1skPrefix': VendorKeyBuilder.gsi1SkStatusOperationalPrefix(
          params.status,
          params.operationalStatus,
        ),
      };
    } else if (params.status) {
      queryParams.KeyConditionExpression =
        'GSI1PK = :gsi1pk AND begins_with(GSI1SK, :gsi1skPrefix)';
      queryParams.ExpressionAttributeValues = {
        ':gsi1pk': VendorKeyBuilder.gsi1Pk(),
        ':gsi1skPrefix': VendorKeyBuilder.gsi1SkStatusPrefix(params.status),
      };
    } else if (params.operationalStatus) {
      queryParams.KeyConditionExpression = 'GSI1PK = :gsi1pk';
      queryParams.FilterExpression = 'operationalStatus = :operationalStatus';
      queryParams.ExpressionAttributeValues = {
        ':gsi1pk': VendorKeyBuilder.gsi1Pk(),
        ':operationalStatus': params.operationalStatus,
      };
    } else {
      queryParams.KeyConditionExpression = 'GSI1PK = :gsi1pk';
      queryParams.ExpressionAttributeValues = {
        ':gsi1pk': VendorKeyBuilder.gsi1Pk(),
      };
    }

    return this.queryPage<VendorDdbItem>(queryParams);
  }

  async listVendorsByCity(
    params: VendorCityListQueryParams,
  ): Promise<VendorPageResult> {
    const queryParams: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: GSI2_INDEX,
      Limit: params.limit,
      ExclusiveStartKey: params.lastEvaluatedKey,
    };

    if (params.postalCode) {
      queryParams.KeyConditionExpression =
        'GSI2PK = :gsi2pk AND begins_with(GSI2SK, :gsi2skPrefix)';
      queryParams.ExpressionAttributeValues = {
        ':gsi2pk': VendorKeyBuilder.gsi2Pk(params.city),
        ':gsi2skPrefix': VendorKeyBuilder.gsi2SkPostalPrefix(params.postalCode),
      };
    } else {
      queryParams.KeyConditionExpression = 'GSI2PK = :gsi2pk';
      queryParams.ExpressionAttributeValues = {
        ':gsi2pk': VendorKeyBuilder.gsi2Pk(params.city),
      };
    }

    return this.queryPage<VendorDdbItem>(queryParams);
  }

  async listVendorsByPostalCode(
    params: VendorPostalListQueryParams,
  ): Promise<VendorPageResult> {
    const queryParams: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: GSI1_INDEX,
      KeyConditionExpression: 'GSI1PK = :gsi1pk',
      FilterExpression: 'addressPostalCode = :postalCode',
      ExpressionAttributeValues: {
        ':gsi1pk': VendorKeyBuilder.gsi1Pk(),
        ':postalCode': params.postalCode,
      },
      Limit: params.limit,
      ExclusiveStartKey: params.lastEvaluatedKey,
    };

    return this.queryPage<VendorDdbItem>(queryParams);
  }

  async getVendorsByIds(vendorIds: string[]): Promise<VendorDdbItem[]> {
    if (vendorIds.length === 0) {
      return [];
    }

    return this.batchGet<VendorDdbItem>({
      RequestItems: {
        [this.getTableName()]: {
          Keys: vendorIds.map((vendorId) => ({
            PK: VendorKeyBuilder.vendorPk(vendorId),
            SK: VendorKeyBuilder.vendorSk(),
          })),
        },
      },
    });
  }

  async listStatusHistory(
    vendorId: string,
    limit = 50,
  ): Promise<VendorStatusHistoryDdbItem[]> {
    const page = await this.queryPage<VendorStatusHistoryDdbItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': VendorKeyBuilder.vendorPk(vendorId),
        ':sk': VendorKeyBuilder.statusHistorySkPrefix(),
      },
      ScanIndexForward: false,
      Limit: limit,
    });
    return page.items;
  }

  async transactVendorProfile(input: {
    profile: VendorDdbItem;
    expectedUpdatedAt?: string;
    expectedRevision?: number;
    expectedStatus?: VendorStatus;
    puts?: Array<{
      item:
        | Record<string, unknown>
        | VendorCommunityDdbItem
        | VendorStatusHistoryDdbItem;
      condition?: 'exists' | 'not_exists';
    }>;
    deletes?: Array<{ PK: string; SK: string }>;
  }): Promise<void> {
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const conditions = ['attribute_exists(PK)', 'attribute_exists(SK)'];

    if (input.expectedStatus) {
      names['#status'] = 'status';
      values[':expectedStatus'] = input.expectedStatus;
      conditions.push('#status = :expectedStatus');
    }

    if (input.expectedUpdatedAt) {
      values[':expectedUpdatedAt'] = input.expectedUpdatedAt;
      conditions.push('updatedAt = :expectedUpdatedAt');
    }
    if (input.expectedRevision !== undefined) {
      names['#revision'] = 'revision';
      values[':expectedRevision'] = input.expectedRevision;
      conditions.push(
        '(#revision = :expectedRevision OR attribute_not_exists(#revision))',
      );
    }

    const profilePut: Record<string, unknown> = {
      TableName: this.getTableName(),
      Item: VendorsMapper.withDiscoveryKeys(input.profile),
      ConditionExpression: conditions.join(' AND '),
    };
    if (Object.keys(names).length > 0) {
      profilePut.ExpressionAttributeNames = names;
    }
    if (Object.keys(values).length > 0) {
      profilePut.ExpressionAttributeValues = values;
    }

    const transactItems: Array<Record<string, unknown>> = [{ Put: profilePut }];

    for (const put of input.puts ?? []) {
      const entry: Record<string, unknown> = {
        TableName: this.getTableName(),
        Item: put.item,
      };
      if (put.condition === 'not_exists') {
        entry.ConditionExpression =
          'attribute_not_exists(PK) AND attribute_not_exists(SK)';
      } else if (put.condition === 'exists') {
        entry.ConditionExpression =
          'attribute_exists(PK) AND attribute_exists(SK)';
      }
      transactItems.push({ Put: entry });
    }

    for (const key of input.deletes ?? []) {
      transactItems.push({
        Delete: {
          TableName: this.getTableName(),
          Key: key,
          ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK)',
        },
      });
    }

    await this.transactWrite({
      TransactItems: transactItems as never,
    });
  }
}

let repository: VendorsRepository;

export function getVendorsRepository() {
  if (!repository) {
    repository = new VendorsRepository();
  }

  return repository;
}
