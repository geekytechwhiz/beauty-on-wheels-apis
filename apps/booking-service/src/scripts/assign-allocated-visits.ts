/* eslint-disable mvrx/no-direct-dynamodb, mvrx/enforce-platform-logger, no-console -- one-off operator script that owns its client */
/**
 * Idempotent backfill: assigns SCHEDULED capacity-engine v2 visits to the crew whose capacity
 * was sold, for visits created before that happened by itself. Without it those visits are
 * missing from the shared team queue until a manager assigns them.
 *
 * A visit whose assignment a manager removed on purpose (last history event UNASSIGNED) is
 * reported and left alone. Dry-run by default.
 *
 *   pnpm exec tsx apps/booking-service/src/scripts/assign-allocated-visits.ts \
 *     --table booking-service-dev-booking [--apply --confirm-table booking-service-dev-booking]
 *
 * Rollback: the visits listed under `applied` carry crewAssignment.assignedBy 'capacityAllocation';
 * remove the assignment with DELETE /vendors/{vendorId}/package-visits/{visitId}/assignment.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';

import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { assignVisit, buildAssignmentHistoryEntry } from '../domain/crew-assignment';
import { CAPACITY_ALLOCATION_ACTOR } from '../domain/manifest-visits';
import { toAssignmentHistoryItem } from '../repositories/customer-plans.repository';
import {
  PACKAGE_VISIT_STATUS,
  VISIT_ASSIGNMENT_EVENT,
  type PackageVisitAssignmentHistoryRecord,
  type PackageVisitDdbItem,
} from '../types/package-visit.types';

export interface AssignAllocatedVisitsReport {
  dryRun: boolean;
  visitsToAssign: number;
  /** A manager removed the assignment on purpose. */
  leftUnassigned: string[];
  applied: string[];
  failed: Array<{ visitId: string; message: string }>;
}

export function needsAssignment(visit: PackageVisitDdbItem): boolean {
  return visit.capacityEngine === CAPACITY_ENGINE.V2
    && visit.status === PACKAGE_VISIT_STATUS.SCHEDULED
    && Boolean(visit.allocatedCrewId)
    && !visit.crewAssignment
    && !visit.pendingTransfer;
}

async function removedByManager(doc: DynamoDBDocumentClient, table: string, visitId: string): Promise<boolean> {
  const page = await doc.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
    ExpressionAttributeValues: { ':pk': `VISIT#${visitId}`, ':sk': 'ASSIGNMENT_HISTORY#' },
  }));
  const last = ((page.Items ?? []) as PackageVisitAssignmentHistoryRecord[]).sort((left, right) => right.at.localeCompare(left.at))[0];
  return last?.event === VISIT_ASSIGNMENT_EVENT.UNASSIGNED;
}

export async function assignAllocatedVisits(input: {
  doc: DynamoDBDocumentClient;
  table: string;
  apply: boolean;
  now?: Date;
}): Promise<AssignAllocatedVisitsReport> {
  const { doc, table } = input;
  const now = (input.now ?? new Date()).toISOString();
  const report: AssignAllocatedVisitsReport = { dryRun: !input.apply, visitsToAssign: 0, leftUnassigned: [], applied: [], failed: [] };
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new ScanCommand({
      TableName: table,
      ExclusiveStartKey,
      FilterExpression: 'entityType = :visit AND capacityEngine = :v2 AND attribute_not_exists(crewAssignment)',
      ExpressionAttributeValues: { ':visit': 'PackageVisit', ':v2': CAPACITY_ENGINE.V2 },
    }));
    ExclusiveStartKey = page.LastEvaluatedKey;
    for (const visit of ((page.Items ?? []) as PackageVisitDdbItem[]).filter(needsAssignment)) {
      if (await removedByManager(doc, table, visit.visitId)) {
        report.leftUnassigned.push(visit.visitId);
        continue;
      }
      report.visitsToAssign += 1;
      if (!input.apply) continue;
      // assignVisit keeps every other attribute, keys included; the crew is on no index.
      const next = assignVisit(visit, visit.allocatedCrewId!, CAPACITY_ALLOCATION_ACTOR, now) as PackageVisitDdbItem;
      const history = buildAssignmentHistoryEntry({
        visit, next, eventId: `ALLOCATED#${visit.version}`, event: VISIT_ASSIGNMENT_EVENT.ASSIGNED, actorId: CAPACITY_ALLOCATION_ACTOR, now,
      });
      try {
        await doc.send(new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: table,
                Item: next,
                ConditionExpression: '#version = :expected',
                ExpressionAttributeNames: { '#version': 'version' },
                ExpressionAttributeValues: { ':expected': visit.version },
              },
            },
            { Put: { TableName: table, Item: toAssignmentHistoryItem(history), ConditionExpression: 'attribute_not_exists(PK)' } },
          ],
        }));
        report.applied.push(visit.visitId);
      } catch (error) {
        report.failed.push({ visitId: visit.visitId, message: error instanceof Error ? error.message : String(error) });
      }
    }
  } while (ExclusiveStartKey);
  return report;
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const table = get('--table');
  const apply = argv.includes('--apply');
  if (!table) throw new Error('--table is required');
  if (apply && get('--confirm-table') !== table) throw new Error('--apply needs --confirm-table with the same table name');
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const report = await assignAllocatedVisits({ doc, table, apply });
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(report, null, 2));
  if (report.failed.length > 0) process.exitCode = 1;
}

if (process.argv[1]?.includes('assign-allocated-visits')) {
  main().catch((error) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exitCode = 1;
  });
}
