import { BaseRepository } from '@api-hub/utils';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';

import { env } from '../configs/env.config';
import type { PackageVisitOutboxItem } from '../domain/visit-events';
import type { PackageVisitAssignmentHistoryRecord, PackageVisitRecord } from '../types/package-visit.types';
import {
  TERMINAL_VISIT_TRANSFER_STATUSES,
  type VisitTransferOperation,
} from '../types/visit-transfer.types';
import { toAssignmentHistoryItem, toVisitItemForCheckout } from './customer-plans.repository';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const TRANSFER_DUE_PK = 'VISIT_TRANSFER_DUE';

/**
 * Visit allocation-transfer operations (same booking table).
 *
 *   operation   PK VISIT_TRANSFER#{operationId}  SK OPERATION
 *               GSI2 VISIT_TRANSFER_DUE / {nextAttemptAt}#{operationId}   sparse, non-terminal only
 *
 * GSI2 partitions are disjoint from CHECKOUT_DUE and PAYMENT_EXCEPTION#*.
 */
export class VisitTransfersRepository extends BaseRepository {
  getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  async getOperation(operationId: string): Promise<VisitTransferOperation | null> {
    const item = await this.get<VisitTransferOperation & Record<string, unknown>>(
      this.getTableName(),
      { PK: `VISIT_TRANSFER#${operationId}`, SK: 'OPERATION' },
      { consistent: true },
    );
    if (!item) return null;
    const operation: Record<string, unknown> = { ...item };
    for (const key of ['PK', 'SK', 'GSI2PK', 'GSI2SK', 'entityType']) delete operation[key];
    return operation as unknown as VisitTransferOperation;
  }

  /** Creates the operation and fences the visit in one transaction. */
  async createFenced(operation: VisitTransferOperation, fencedVisit: PackageVisitRecord, expectedVisitVersion: number): Promise<void> {
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toOperationItem(operation),
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: toVisitItemForCheckout(fencedVisit),
            ConditionExpression: 'version = :expected AND #status = :scheduled AND attribute_not_exists(pendingTransfer)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':expected': expectedVisitVersion, ':scheduled': 'SCHEDULED' },
          },
        },
      ],
    });
  }

  /** Optimistic transition, optionally with the visit write and history row in the same transaction. */
  async save(next: VisitTransferOperation, expectedVersion: number, extra: TransactItem[] = []): Promise<VisitTransferOperation> {
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toOperationItem(next),
            ConditionExpression: 'version = :expected',
            ExpressionAttributeValues: { ':expected': expectedVersion },
          },
        },
        ...extra,
      ],
    });
    return next;
  }

  /** Visit write that only applies while this operation still holds the fence. */
  fencedVisitPut(next: PackageVisitRecord, expectedVersion: number, operationId: string): TransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: toVisitItemForCheckout(next),
        ConditionExpression: 'version = :visitVersion AND pendingTransfer.operationId = :operationId',
        ExpressionAttributeValues: { ':visitVersion': expectedVersion, ':operationId': operationId },
      },
    };
  }

  historyPut(history: PackageVisitAssignmentHistoryRecord): TransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: toAssignmentHistoryItem(history),
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    };
  }

  outboxPut(item: PackageVisitOutboxItem): TransactItem {
    return { Put: { TableName: this.getTableName(), Item: item, ConditionExpression: 'attribute_not_exists(PK)' } };
  }

  /** Recovery queue: non-terminal operations whose next attempt is due, oldest first. */
  async listDue(nowIso: string, limit: number): Promise<string[]> {
    const page = await this.queryPage<{ operationId: string }>({
      TableName: this.getTableName(),
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK <= :upTo',
      ExpressionAttributeValues: { ':pk': TRANSFER_DUE_PK, ':upTo': `${nowIso}#\uffff` },
      ScanIndexForward: true,
      Limit: limit,
    });
    return page.items.map((item) => item.operationId);
  }
}

function toOperationItem(operation: VisitTransferOperation): Record<string, unknown> {
  const due = !TERMINAL_VISIT_TRANSFER_STATUSES.includes(operation.status) && operation.nextAttemptAt;
  return {
    PK: `VISIT_TRANSFER#${operation.operationId}`,
    SK: 'OPERATION',
    entityType: 'VisitTransferOperation',
    ...operation,
    ...(due ? { GSI2PK: TRANSFER_DUE_PK, GSI2SK: `${operation.nextAttemptAt}#${operation.operationId}` } : {}),
  };
}

let repository: VisitTransfersRepository | undefined;

export function getVisitTransfersRepository(): VisitTransfersRepository {
  repository ??= new VisitTransfersRepository();
  return repository;
}
