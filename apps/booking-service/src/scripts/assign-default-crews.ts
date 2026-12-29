/* eslint-disable mvrx/no-direct-dynamodb, mvrx/enforce-platform-logger, no-console -- one-off operator script that owns its client */
/**
 * Idempotent backfill: gives SCHEDULED legacy visits without a crew to the crew the vendor
 * committed to their community and window, for visits paid before that happened by itself.
 * Same rule and limits as DefaultCrewService. Visits above the commitment stay unassigned.
 *
 * A visit whose assignment a manager removed on purpose is left alone. Dry-run by default.
 * Needs VENDOR_FUNCTION_PREFIX, as in serverless.yml.
 *
 *   pnpm exec tsx apps/booking-service/src/scripts/assign-default-crews.ts \
 *     --table booking-table-dev --vendor <vendorId> [--apply --confirm-table booking-table-dev]
 *
 * Rollback: the visits listed under `applied` carry crewAssignment.assignedBy 'capacityCommitment';
 * remove the assignment with DELETE /vendors/{vendorId}/package-visits/{visitId}/assignment.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';

import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { buildAssignmentHistoryEntry } from '../domain/crew-assignment';
import { DEFAULT_CREW_ACTOR, assignDefaultCrews } from '../domain/crew-day-capacity';
import { visitIndexDate } from '../domain/package-visit';
import { getCapacityCommitmentGateway } from '../integrations/capacity-commitments.client';
import { getSchedulingCrewGateway } from '../integrations/scheduling-crews.client';
import { toAssignmentHistoryItem } from '../repositories/customer-plans.repository';
import {
  PACKAGE_VISIT_STATUS,
  VISIT_ASSIGNMENT_EVENT,
  type PackageVisitAssignmentHistoryRecord,
  type PackageVisitDdbItem,
} from '../types/package-visit.types';

async function removedByManager(doc: DynamoDBDocumentClient, table: string, visitId: string): Promise<boolean> {
  const page = await doc.send(new QueryCommand({
    TableName: table,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
    ExpressionAttributeValues: { ':pk': `VISIT#${visitId}`, ':sk': 'ASSIGNMENT_HISTORY#' },
  }));
  const last = ((page.Items ?? []) as PackageVisitAssignmentHistoryRecord[]).sort((left, right) => right.at.localeCompare(left.at))[0];
  return last?.event === VISIT_ASSIGNMENT_EVENT.UNASSIGNED;
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const table = get('--table');
  const vendorId = get('--vendor');
  const apply = argv.includes('--apply');
  if (!table || !vendorId) throw new Error('--table and --vendor are required');
  if (apply && get('--confirm-table') !== table) throw new Error('--apply needs --confirm-table with the same table name');
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });

  const visits: PackageVisitDdbItem[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new ScanCommand({
      TableName: table,
      ExclusiveStartKey,
      FilterExpression: 'entityType = :visit AND vendorId = :vendor',
      ExpressionAttributeValues: { ':visit': 'PackageVisit', ':vendor': vendorId },
    }));
    visits.push(...((page.Items ?? []) as PackageVisitDdbItem[]));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);

  const waiting: PackageVisitDdbItem[] = [];
  const leftUnassigned: string[] = [];
  for (const visit of visits) {
    if (visit.capacityEngine === CAPACITY_ENGINE.V2 || visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED || visit.crewAssignment) continue;
    if (await removedByManager(doc, table, visit.visitId)) leftUnassigned.push(visit.visitId);
    else waiting.push(visit);
  }

  const booked = new Map<string, PackageVisitDdbItem[]>();
  for (const visit of visits) {
    const date = visitIndexDate(visit);
    if (date) booked.set(date, [...(booked.get(date) ?? []), visit]);
  }
  const now = new Date().toISOString();
  const [supplies, crews] = await Promise.all([
    getCapacityCommitmentGateway().listSupply(vendorId),
    getSchedulingCrewGateway().listCrews(vendorId),
  ]);
  const crewNames = new Map(crews.map((crew) => [crew.crewId, crew.name]));
  const planned: Array<{ visitId: string; date?: string; crew?: string }> = [];
  const applied: string[] = [];
  const failed: Array<{ visitId: string; message: string }> = [];
  for (const planId of new Set(waiting.map((visit) => visit.planId))) {
    const plan = (await doc.send(new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'PK = :pk',
      FilterExpression: 'entityType = :plan',
      ExpressionAttributeValues: { ':pk': `CUSTOMER_PLAN#${planId}`, ':plan': 'CustomerPlan' },
    }))).Items?.[0];
    if (!plan) throw new Error(`Plan ${planId} was not found`);
    const mine = waiting.filter((visit) => visit.planId === planId);
    const assigned = assignDefaultCrews({ visits: mine, supplies, crews, booked, offeringId: plan.offeringId || plan.packageId, now });
    for (const [index, result] of assigned.entries()) {
      const visit = mine[index];
      const date = visitIndexDate(visit);
      const crewId = result.crewAssignment?.crewId;
      planned.push({ visitId: visit.visitId, date, crew: crewId && `${crewNames.get(crewId)} (${crewId})` });
      if (!crewId) continue;
      // Later plans must see the places this one took.
      if (date) booked.set(date, (booked.get(date) ?? []).map((row) => (row.visitId === visit.visitId ? result as PackageVisitDdbItem : row)));
      if (!apply) continue;
      // Every other attribute is kept, keys included; the crew is on no index.
      const next = { ...result, updatedAt: now, version: visit.version + 1 } as PackageVisitDdbItem;
      const history = buildAssignmentHistoryEntry({
        visit, next, eventId: `DEFAULT_CREW#${next.version}`, event: VISIT_ASSIGNMENT_EVENT.ASSIGNED, actorId: DEFAULT_CREW_ACTOR, now,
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
        applied.push(visit.visitId);
      } catch (error) {
        failed.push({ visitId: visit.visitId, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  console.log(JSON.stringify({ dryRun: !apply, planned, leftUnassigned, applied, failed }, null, 2));
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
