import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import { AvailabilityKeyBuilder } from '../domain/keys';
import { HolidayItem } from '../types/records';

export class HolidaysRepository extends BaseRepository {
  public getTableName(): string {
    return env.DYNAMODB_TABLE_NAME;
  }

  async getCanonical(canonicalPk: string, canonicalSk: string): Promise<HolidayItem | null> {
    return this.get<HolidayItem>(this.getTableName(), {
      PK: canonicalPk,
      SK: canonicalSk,
    });
  }

  async listBranchHolidays(vendorId: string, branchId: string): Promise<HolidayItem[]> {
    return this.queryAll<HolidayItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': AvailabilityKeyBuilder.branchHolidayPk(vendorId, branchId),
        ':prefix': 'HOLIDAY#',
      },
    });
  }

  async listVendorHolidays(vendorId: string): Promise<HolidayItem[]> {
    return this.queryAll<HolidayItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': AvailabilityKeyBuilder.vendorHolidayPk(vendorId),
        ':prefix': 'HOLIDAY#',
      },
    });
  }
}

let repository: HolidaysRepository;

export function getHolidaysRepository(): HolidaysRepository {
  if (!repository) {
    repository = new HolidaysRepository();
  }
  return repository;
}
