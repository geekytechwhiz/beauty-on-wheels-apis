import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import {
  StaffAvailabilityHistoryRecord,
  StaffAvailabilityKeys,
  StaffAvailabilityRecord,
} from './staff-availability';

export class StaffAvailabilityRepository extends BaseRepository {
  getTableName(): string {
    return process.env.DYNAMODB_TABLE_NAME || env.DYNAMODB_TABLE_NAME;
  }

  async getDay(vendorId: string, staffId: string, date: string): Promise<StaffAvailabilityRecord | null> {
    return this.get<StaffAvailabilityRecord>(
      this.getTableName(),
      { PK: StaffAvailabilityKeys.staffPk(vendorId, staffId), SK: StaffAvailabilityKeys.daySk(date) },
      { consistent: true },
    );
  }

  async listStaffRange(
    vendorId: string,
    staffId: string,
    fromDate: string,
    toDate: string,
  ): Promise<StaffAvailabilityRecord[]> {
    return this.queryAll<StaffAvailabilityRecord>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
      ExpressionAttributeValues: {
        ':pk': StaffAvailabilityKeys.staffPk(vendorId, staffId),
        ':from': StaffAvailabilityKeys.daySk(fromDate),
        ':to': StaffAvailabilityKeys.daySk(toDate),
      },
    });
  }

  /** Every declaration of the vendor's staff in the range, via the vendor/date index. */
  async listVendorRange(vendorId: string, fromDate: string, toDate: string): Promise<StaffAvailabilityRecord[]> {
    return this.queryAll<StaffAvailabilityRecord>({
      TableName: this.getTableName(),
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK BETWEEN :from AND :to',
      ExpressionAttributeValues: {
        ':pk': StaffAvailabilityKeys.vendorIndexPk(vendorId),
        ':from': `DATE#${fromDate}#`,
        ':to': `DATE#${toDate}#\uffff`,
      },
    });
  }

  /**
   * Writes the day and its history row atomically. `expectedRevision` undefined means the
   * day must not exist yet; otherwise the stored revision must match.
   */
  async saveDay(
    next: StaffAvailabilityRecord,
    history: StaffAvailabilityHistoryRecord,
    expectedRevision: number | undefined,
  ): Promise<void> {
    const table = this.getTableName();
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: table,
            Item: next,
            ...(expectedRevision === undefined
              ? { ConditionExpression: 'attribute_not_exists(PK)' }
              : {
                  ConditionExpression: 'revision = :expected',
                  ExpressionAttributeValues: { ':expected': expectedRevision },
                }),
          },
        },
        {
          Put: {
            TableName: table,
            Item: history,
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
      ],
    });
  }
}

let repository: StaffAvailabilityRepository | undefined;

export function getStaffAvailabilityRepository(): StaffAvailabilityRepository {
  repository ??= new StaffAvailabilityRepository();
  return repository;
}
