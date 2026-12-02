/**
 * Idempotent backfill for admin CustomerPlan global list on sparse GSI2.
 *
 * Sets on entityType=CustomerPlan rows missing the index:
 *   GSI2PK = PLAN_LIST
 *   GSI2SK = PLAN#{createdAt}#{planId}
 *
 * Dry-run by default. Safe to resume with --start-key.
 *
 * Report only:
 *   pnpm exec ts-node --transpile-only apps/booking-service/src/scripts/backfill-plan-list-index.ts \
 *     --table booking-service-<stage>-booking
 *
 * Apply:
 *   pnpm exec ts-node --transpile-only apps/booking-service/src/scripts/backfill-plan-list-index.ts \
 *     --table booking-service-<stage>-booking --apply
 *
 * Deploy order: ship writers that set GSI2 on create/save → run this backfill →
 * rely on GET /admin/customer-plans.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  ScanCommand,
  UpdateCommand,
  type NativeAttributeValue,
} from '@aws-sdk/lib-dynamodb';

interface PlanBackfillItem {
  PK?: string;
  SK?: string;
  entityType?: string;
  planId?: string;
  createdAt?: string;
  GSI2PK?: string;
  GSI2SK?: string;
}

export interface PlanListBackfillReport {
  dryRun: boolean;
  scannedItems: number;
  plansNeedingGsi2: number;
  applied: string[];
  skipped: number;
  failed: Array<{ key: string; message: string }>;
  lastEvaluatedKey?: Record<string, NativeAttributeValue>;
}

function parseArgs(argv: string[]) {
  const tableIdx = argv.indexOf('--table');
  const table = tableIdx >= 0 ? argv[tableIdx + 1] : process.env.DYNAMODB_TABLE_NAME;
  const apply = argv.includes('--apply');
  const startIdx = argv.indexOf('--start-key');
  const startKey = startIdx >= 0
    ? JSON.parse(argv[startIdx + 1]) as Record<string, NativeAttributeValue>
    : undefined;
  const pageSizeIdx = argv.indexOf('--page-size');
  const pageSize = pageSizeIdx >= 0 ? Number(argv[pageSizeIdx + 1]) : 100;
  if (!table) throw new Error('--table or DYNAMODB_TABLE_NAME is required');
  return {
    table,
    apply,
    startKey,
    pageSize: Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 100,
  };
}

/** Returns desired GSI2 keys when the plan row needs backfill; otherwise null. */
export function planListGsi2(
  item: PlanBackfillItem,
): { GSI2PK: string; GSI2SK: string } | null {
  if (item.entityType !== 'CustomerPlan') return null;
  const planId = item.planId?.trim();
  const createdAt = item.createdAt?.trim();
  if (!planId || !createdAt) return null;
  const expectedPk = 'PLAN_LIST';
  const expectedSk = `PLAN#${createdAt}#${planId}`;
  if (item.GSI2PK === expectedPk && item.GSI2SK === expectedSk) return null;
  return { GSI2PK: expectedPk, GSI2SK: expectedSk };
}

export async function runPlanListBackfill(input: {
  table: string;
  apply: boolean;
  startKey?: Record<string, NativeAttributeValue>;
  pageSize: number;
  client?: DynamoDBDocumentClient;
}): Promise<PlanListBackfillReport> {
  const doc = input.client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const report: PlanListBackfillReport = {
    dryRun: !input.apply,
    scannedItems: 0,
    plansNeedingGsi2: 0,
    applied: [],
    skipped: 0,
    failed: [],
  };

  let exclusiveStartKey = input.startKey;
  do {
    const page = await doc.send(new ScanCommand({
      TableName: input.table,
      ExclusiveStartKey: exclusiveStartKey,
      Limit: input.pageSize,
      FilterExpression: 'entityType = :plan',
      ExpressionAttributeValues: {
        ':plan': 'CustomerPlan',
      },
    }));
    exclusiveStartKey = page.LastEvaluatedKey;
    report.lastEvaluatedKey = page.LastEvaluatedKey;

    for (const raw of page.Items ?? []) {
      const item = raw as PlanBackfillItem;
      report.scannedItems += 1;
      const key = `${item.PK ?? ''} / ${item.SK ?? ''}`;

      const gsi2 = planListGsi2(item);
      if (!gsi2) {
        report.skipped += 1;
        continue;
      }

      report.plansNeedingGsi2 += 1;
      if (!input.apply) continue;
      try {
        await doc.send(new UpdateCommand({
          TableName: input.table,
          Key: { PK: item.PK, SK: item.SK },
          UpdateExpression: 'SET GSI2PK = :pk, GSI2SK = :sk',
          ConditionExpression: 'attribute_exists(PK) AND entityType = :plan',
          ExpressionAttributeValues: {
            ':pk': gsi2.GSI2PK,
            ':sk': gsi2.GSI2SK,
            ':plan': 'CustomerPlan',
          },
        }));
        report.applied.push(`plan-gsi2:${key}`);
      } catch (error) {
        report.failed.push({
          key,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } while (exclusiveStartKey);

  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = await runPlanListBackfill(args);
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(report, null, 2));
  if (report.failed.length > 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exitCode = 1;
  });
}
