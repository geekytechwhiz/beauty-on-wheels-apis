import type {
  CapacityCommitmentOutboxDdbItem,
  CapacityCommitmentRevisionDdbItem,
} from '../domain/commitment-supply';
import { VendorKeyBuilder } from '../utils/constants/vendor-key-builder';

/** Rows written with every crew-minute commitment version. */
export interface CommitmentSupplyWrite {
  revision: CapacityCommitmentRevisionDdbItem;
  outbox: CapacityCommitmentOutboxDdbItem;
  crewIds: string[];
}

export function createOnlyPut(tableName: string, item: object): Record<string, unknown> {
  return {
    Put: {
      TableName: tableName,
      Item: item,
      ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
    },
  };
}

/** Revision then outbox: both create-only, so one commitment version is written exactly once. */
export function supplyRecordPuts(tableName: string, supply: CommitmentSupplyWrite): Record<string, unknown>[] {
  return [createOnlyPut(tableName, supply.revision), createOnlyPut(tableName, supply.outbox)];
}

/**
 * Crew rows must still be ACTIVE at commit time. A crew deactivated after the
 * service read fails the transaction instead of committing an unavailable crew.
 */
export function crewActiveChecks(
  tableName: string,
  vendorId: string,
  crewIds: readonly string[],
): Record<string, unknown>[] {
  return crewIds.map((crewId) => ({
    ConditionCheck: {
      TableName: tableName,
      Key: { PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.crewSk(crewId) },
      ConditionExpression: '#status = :active',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':active': 'ACTIVE' },
    },
  }));
}
