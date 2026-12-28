import { BaseRepository } from '@api-hub/utils';

import { env } from '../configs/env.config';
import {
  CAPACITY_CHANGE_STATUS,
  CHANGEABLE_COMMITMENT_STATUSES,
  CapacityChangeRequestDdbItem,
  CapacityChangeStatus,
  capacityChangeKeys,
} from '../domain/capacity-change';
import {
  CAPACITY_COMMITMENT_STATUS,
  CapacityCommitmentStatus,
  CapacityLedgerDdbItem,
} from '../domain/capacity-commitment';
import type { CrewMinuteCommitment } from '../domain/commitment-supply';
import {
  CAPACITY_LEDGER_ENTITY_TYPE,
  VendorKeyBuilder,
  capacityCommitmentOpsIndex,
} from '../utils/constants/vendor-key-builder';
import { CommitmentSupplyWrite, crewActiveChecks, supplyRecordPuts } from './commitment-supply-writes';

export interface CapacityChangeIdempotencyItem {
  PK: string;
  SK: string;
  requestHash: string;
  requestId: string;
  vendorId: string;
  entityType: 'CapacityChangeIdempotency';
}

interface LookupItem {
  PK: string;
  SK: string;
  vendorId: string;
  entityType: 'CapacityChangeLookup';
}

/**
 * Transaction item order is part of the contract with CapacityChangeRequestsService.
 * CREATE_TX: idempotency, request, lookup, commitment update.
 */
export const CHANGE_CREATE_TX = { IDEMPOTENCY: 0, REQUEST: 1, LOOKUP: 2, COMMITMENT: 3 } as const;
/** Approve: request, commitment, ledger, then (crew-minute) revision, outbox and crew checks. */
export const CHANGE_APPROVE_TX = {
  REQUEST: 0,
  COMMITMENT: 1,
  LEDGER: 2,
  REVISION: 3,
  OUTBOX: 4,
  CREW_CHECKS_FROM: 5,
} as const;

/**
 * Persistence for capacity-change requests. The commitment rows themselves belong to
 * the capacity-proposals feature (CapacityCommitmentDdbItem); this repository only
 * flips their status/quantity inside the same transaction as the request.
 */
export class CapacityChangeRequestsRepository extends BaseRepository {
  getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  async getRequest(vendorId: string, requestId: string): Promise<CapacityChangeRequestDdbItem | null> {
    return this.get<CapacityChangeRequestDdbItem>(
      this.getTableName(),
      { PK: capacityChangeKeys.pk(vendorId), SK: capacityChangeKeys.sk(requestId) },
      { consistent: true },
    );
  }

  async getRequestById(requestId: string): Promise<CapacityChangeRequestDdbItem | null> {
    const lookup = await this.get<LookupItem>(
      this.getTableName(),
      { PK: capacityChangeKeys.lookupPk(requestId), SK: capacityChangeKeys.lookupSk() },
      { consistent: true },
    );
    return lookup ? this.getRequest(lookup.vendorId, requestId) : null;
  }

  async getIdempotency(vendorId: string, key: string): Promise<CapacityChangeIdempotencyItem | null> {
    return this.get<CapacityChangeIdempotencyItem>(this.getTableName(), {
      PK: capacityChangeKeys.idempotencyPk(vendorId, key),
      SK: capacityChangeKeys.idempotencySk(),
    }, { consistent: true });
  }

  async listVendorRequests(vendorId: string): Promise<CapacityChangeRequestDdbItem[]> {
    return this.queryAll<CapacityChangeRequestDdbItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': capacityChangeKeys.pk(vendorId),
        ':prefix': capacityChangeKeys.skPrefix(),
      },
      ScanIndexForward: false,
    });
  }

  async listByStatus(status: CapacityChangeStatus, limit: number): Promise<CapacityChangeRequestDdbItem[]> {
    const page = await this.queryPage<CapacityChangeRequestDdbItem>({
      TableName: this.getTableName(),
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': capacityChangeKeys.gsi1Pk(),
        ':prefix': `STATUS#${status}#`,
      },
      ScanIndexForward: false,
      Limit: limit,
    });
    return page.items;
  }

  /**
   * Files the request and moves the commitment to CHANGE_PENDING in one transaction.
   * Quantity is deliberately not touched. The commitment must still be ACTIVE/REDUCED
   * at the quantity the caller read and must not already have a pending change.
   */
  async createRequest(input: {
    item: CapacityChangeRequestDdbItem;
    idempotency: { key: string; requestHash: string };
    expectedCommitmentQuantity: number;
    updatedAt: string;
    communityId: string;
    windowStartDate: string;
  }): Promise<void> {
    const { item } = input;
    const idempotency: CapacityChangeIdempotencyItem = {
      PK: capacityChangeKeys.idempotencyPk(item.vendorId, input.idempotency.key),
      SK: capacityChangeKeys.idempotencySk(),
      requestHash: input.idempotency.requestHash,
      requestId: item.requestId,
      vendorId: item.vendorId,
      entityType: 'CapacityChangeIdempotency',
    };
    const lookup: LookupItem = {
      PK: capacityChangeKeys.lookupPk(item.requestId),
      SK: capacityChangeKeys.lookupSk(),
      vendorId: item.vendorId,
      entityType: 'CapacityChangeLookup',
    };
    const holdable = CHANGEABLE_COMMITMENT_STATUSES.reduce<Record<string, CapacityCommitmentStatus>>(
      (acc, status, index) => ({ ...acc, [`:ok${index}`]: status }),
      {},
    );
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: idempotency,
            ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: item,
            ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: lookup,
            ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
          },
        },
        {
          Update: {
            TableName: this.getTableName(),
            Key: commitmentKey(item.vendorId, item.commitmentId),
            UpdateExpression:
              'SET #status = :pending, pendingChangeRequestId = :requestId, updatedAt = :now, '
              + COMMITMENT_INDEX_SET,
            ConditionExpression:
              `attribute_exists(PK) AND #status IN (${Object.keys(holdable).join(', ')})`
              + ' AND quantity = :quantity AND attribute_not_exists(pendingChangeRequestId)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ...holdable,
              ':pending': CAPACITY_COMMITMENT_STATUS.CHANGE_PENDING,
              ':requestId': item.requestId,
              ':quantity': input.expectedCommitmentQuantity,
              ':now': input.updatedAt,
              ...commitmentIndexValues({
                status: CAPACITY_COMMITMENT_STATUS.CHANGE_PENDING,
                communityId: input.communityId,
                windowStartDate: input.windowStartDate,
                commitmentId: item.commitmentId,
              }),
            },
          },
        },
      ],
    });
  }

  /**
   * Approval. Writes the APPROVED request, the new commitment quantity/status, and bumps
   * the vendor capacity ledger so a concurrent proposal accept recomputes against the new
   * quantity. Fails (ConditionalWriteConflictError) if the request is no longer PENDING at
   * the version read, or if the commitment's quantity or sold count moved since it was read.
   */
  async approve(input: {
    item: CapacityChangeRequestDdbItem;
    expectedVersion: number;
    expectedQuantity: number;
    expectedSoldQuantity: number;
    /** When set, the approval also requires claimedPeriodQuantity to be unchanged. */
    expectedClaimedQuantity?: number;
    newQuantity: number;
    newStatus: CapacityCommitmentStatus;
    salesBlocked: boolean;
    expectedLedgerVersion: number;
    communityId: string;
    windowStartDate: string;
    /** Crew-minute commitments: next supply version and its revision/outbox rows. */
    supply?: {
      expectedCommitmentVersion: number;
      next: Pick<CrewMinuteCommitment, 'commitmentVersion' | 'capacityTerms' | 'capacitySummary' | 'window'>;
      write: CommitmentSupplyWrite;
    };
  }): Promise<void> {
    const { item, supply } = input;
    const claimedCondition = input.expectedClaimedQuantity === undefined
      ? ''
      : input.expectedClaimedQuantity === 0
        ? ' AND (attribute_not_exists(claimedPeriodQuantity) OR claimedPeriodQuantity = :claimed)'
        : ' AND claimedPeriodQuantity = :claimed';
    const ledger: CapacityLedgerDdbItem = {
      PK: VendorKeyBuilder.vendorPk(item.vendorId),
      SK: VendorKeyBuilder.capacityLedgerSk(),
      vendorId: item.vendorId,
      version: input.expectedLedgerVersion + 1,
      updatedAt: item.updatedAt,
      entityType: CAPACITY_LEDGER_ENTITY_TYPE,
    };
    const ledgerPut: Record<string, unknown> = { TableName: this.getTableName(), Item: ledger };
    if (input.expectedLedgerVersion === 0) {
      ledgerPut.ConditionExpression = 'attribute_not_exists(PK)';
    } else {
      ledgerPut.ConditionExpression = '#version = :expectedLedgerVersion';
      ledgerPut.ExpressionAttributeNames = { '#version': 'version' };
      ledgerPut.ExpressionAttributeValues = { ':expectedLedgerVersion': input.expectedLedgerVersion };
    }
    await this.transactWrite({
      TransactItems: [
        { Put: this.requestVersionPut(item, input.expectedVersion) },
        {
          Update: {
            TableName: this.getTableName(),
            Key: commitmentKey(item.vendorId, item.commitmentId),
            UpdateExpression:
              'SET quantity = :newQuantity, #status = :newStatus, previousQuantity = :quantity,'
              + ' lastChangeRequestId = :requestId, updatedAt = :now, '
              + COMMITMENT_INDEX_SET
              // An approved sales stop outlives a coverage suspension.
              + (input.salesBlocked ? ', salesBlocked = :true, salesBlockedByCoverage = :false' : '')
              + (supply
                ? ', commitmentVersion = :nextVersion, capacityTerms = :terms,'
                  + ' capacitySummary = :summary, #window = :window'
                : '')
              + ' REMOVE pendingChangeRequestId',
            ConditionExpression:
              'attribute_exists(PK) AND #status = :pending AND pendingChangeRequestId = :requestId'
              + ' AND quantity = :quantity AND reservedSoldQuantity = :sold'
              + claimedCondition
              + (supply ? ' AND commitmentVersion = :expectedCommitmentVersion' : ''),
            ExpressionAttributeNames: {
              '#status': 'status',
              ...(supply ? { '#window': 'window' } : {}),
            },
            ExpressionAttributeValues: {
              ':newQuantity': input.newQuantity,
              ':newStatus': input.newStatus,
              ':pending': CAPACITY_COMMITMENT_STATUS.CHANGE_PENDING,
              ':requestId': item.requestId,
              ':quantity': input.expectedQuantity,
              ':sold': input.expectedSoldQuantity,
              ':now': item.updatedAt,
              ...(input.salesBlocked ? { ':true': true, ':false': false } : {}),
              ...(input.expectedClaimedQuantity !== undefined ? { ':claimed': input.expectedClaimedQuantity } : {}),
              ...(supply
                ? {
                  ':expectedCommitmentVersion': supply.expectedCommitmentVersion,
                  ':nextVersion': supply.next.commitmentVersion,
                  ':terms': supply.next.capacityTerms,
                  ':summary': supply.next.capacitySummary,
                  ':window': supply.next.window,
                }
                : {}),
              ...commitmentIndexValues({
                status: input.newStatus,
                communityId: input.communityId,
                windowStartDate: input.windowStartDate,
                commitmentId: item.commitmentId,
              }),
            },
          },
        },
        { Put: ledgerPut },
        ...(supply
          ? [
            ...supplyRecordPuts(this.getTableName(), supply.write),
            ...crewActiveChecks(this.getTableName(), item.vendorId, supply.write.crewIds),
          ]
          : []),
      ] as never,
    });
  }

  /** Rejection. Restores the commitment's prior status; quantity was never changed. */
  async reject(input: {
    item: CapacityChangeRequestDdbItem;
    expectedVersion: number;
    communityId: string;
    windowStartDate: string;
  }): Promise<void> {
    const { item } = input;
    await this.transactWrite({
      TransactItems: [
        { Put: this.requestVersionPut(item, input.expectedVersion) },
        {
          Update: {
            TableName: this.getTableName(),
            Key: commitmentKey(item.vendorId, item.commitmentId),
            UpdateExpression:
              'SET #status = :before, updatedAt = :now, lastChangeRequestId = :requestId, '
              + COMMITMENT_INDEX_SET
              + ' REMOVE pendingChangeRequestId',
            ConditionExpression:
              'attribute_exists(PK) AND #status = :pending AND pendingChangeRequestId = :requestId',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':before': item.commitmentStatusBefore,
              ':pending': CAPACITY_COMMITMENT_STATUS.CHANGE_PENDING,
              ':requestId': item.requestId,
              ':now': item.updatedAt,
              ...commitmentIndexValues({
                status: item.commitmentStatusBefore,
                communityId: input.communityId,
                windowStartDate: input.windowStartDate,
                commitmentId: item.commitmentId,
              }),
            },
          },
        },
      ],
    });
  }

  private requestVersionPut(item: CapacityChangeRequestDdbItem, expectedVersion: number) {
    return {
      TableName: this.getTableName(),
      Item: item,
      ConditionExpression: 'attribute_exists(PK) AND #version = :expectedVersion AND #status = :pending',
      ExpressionAttributeNames: { '#version': 'version', '#status': 'status' },
      ExpressionAttributeValues: {
        ':expectedVersion': expectedVersion,
        ':pending': CAPACITY_CHANGE_STATUS.PENDING,
      },
    };
  }
}

const COMMITMENT_INDEX_SET = 'GSI1PK = :gsi1pk, GSI1SK = :gsi1sk, GSI3PK = :gsi3pk, GSI3SK = :gsi3sk';

function commitmentIndexValues(input: {
  status: string;
  communityId: string;
  windowStartDate: string;
  commitmentId: string;
}): Record<string, string> {
  const index = capacityCommitmentOpsIndex(input);
  return {
    ':gsi1pk': index.GSI1PK,
    ':gsi1sk': index.GSI1SK,
    ':gsi3pk': index.GSI3PK,
    ':gsi3sk': index.GSI3SK,
  };
}

function commitmentKey(vendorId: string, commitmentId: string) {
  return {
    PK: VendorKeyBuilder.vendorPk(vendorId),
    SK: VendorKeyBuilder.capacityCommitmentSk(commitmentId),
  };
}

let repository: CapacityChangeRequestsRepository;

export function getCapacityChangeRequestsRepository() {
  if (!repository) repository = new CapacityChangeRequestsRepository();
  return repository;
}
