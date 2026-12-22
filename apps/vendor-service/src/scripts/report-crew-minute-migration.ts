/* eslint-disable mvrx/no-direct-dynamodb, mvrx/enforce-platform-logger, no-console */
/**
 * Read-only crew-minute migration report. Never writes to DynamoDB and has no
 * --apply mode: legacy slot-unit commitments are not converted (no ×30, no
 * duration multiplication). Active legacy rows are flagged for operations to
 * re-issue as crew-minute proposals; their legacy records stay untouched.
 *
 *   pnpm exec ts-node --esm apps/vendor-service/src/scripts/report-crew-minute-migration.ts \
 *     --table dev-vendor --out crew-minute-migration-report.json
 *
 * Reads all commitments through GSI1 (GSI1PK = CAPACITY_COMMITMENT), paginated.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { writeFileSync } from 'node:fs';

import type { CapacityCommitmentDdbItem } from '../domain/capacity-commitment';
import { buildCrewMinuteMigrationReport } from '../domain/crew-minute-migration-report';
import {
  CAPACITY_COMMITMENT_ENTITY_TYPE,
  VendorKeyBuilder,
} from '../utils/constants/vendor-key-builder';

async function queryAllCommitments(
  doc: DynamoDBDocumentClient,
  tableName: string,
): Promise<CapacityCommitmentDdbItem[]> {
  const items: CapacityCommitmentDdbItem[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk',
        FilterExpression: 'entityType = :entityType',
        ExpressionAttributeValues: {
          ':pk': VendorKeyBuilder.capacityCommitmentGsi1Pk(),
          ':entityType': CAPACITY_COMMITMENT_ENTITY_TYPE,
        },
        ExclusiveStartKey,
      }),
    );
    items.push(...((page.Items ?? []) as CapacityCommitmentDdbItem[]));
    ExclusiveStartKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (ExclusiveStartKey);
  return items;
}

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  if (argv.includes('--apply')) {
    throw new Error('This report is read-only; there is no --apply mode');
  }
  return {
    table: get('--table'),
    out: get('--out') ?? 'crew-minute-migration-report.json',
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.table) {
    throw new Error('--table is required');
  }
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const report = buildCrewMinuteMigrationReport(await queryAllCommitments(doc, args.table));
  writeFileSync(args.out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ out: args.out, ...report.totals }, null, 2));
}

const invokedDirectly = process.argv[1]?.includes('report-crew-minute-migration');
if (invokedDirectly) {
  main().catch((error) => {
      console.error(error);
    process.exitCode = 1;
  });
}
