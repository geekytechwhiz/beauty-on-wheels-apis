/* eslint-disable mvrx/no-direct-dynamodb, mvrx/enforce-platform-logger, no-console */
/**
 * Prepares existing vendors for workforce-based capacity: a default team per vendor and
 * effective-dated membership on every team. Commitments are never changed; the report lists
 * the ones to re-issue as workforce proposals and every exception that needs a decision.
 *
 * Dry run (default, writes nothing to DynamoDB):
 *   pnpm exec tsx apps/vendor-service/src/scripts/migrate-workforce-capacity.ts \
 *     --table vendor-service-dev-vendor --out workforce-migration.json
 *
 * Apply. The table name is repeated on purpose; --vendor limits the run to one vendor:
 *   ... --table <table> --apply --confirm-table <table> [--vendor vn_...]
 *
 * Roll back with the report of the run that applied it:
 *   ... --table <table> --rollback workforce-migration.json --confirm-table <table>
 *
 * Every write is conditional on the revision that was read, so running it again writes nothing
 * new and a team edited meanwhile is reported as failed instead of being overwritten.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, PutCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { readFileSync, writeFileSync } from 'node:fs';

import type { CapacityCommitmentDdbItem } from '../domain/capacity-commitment';
import type { TeamCoverageDdbItem } from '../domain/team-coverage';
import { DEFAULT_WORKFORCE_SETTINGS, type WorkforceSettings } from '../domain/workforce';
import { planVendorMigration, type VendorMigrationInput, type VendorMigrationPlan } from '../domain/workforce-migration';
import type { CrewDdbItem, StaffDdbItem, VendorDdbItem } from '../types/repository.types';
import {
  CAPACITY_COMMITMENT_ENTITY_TYPE,
  CREW_ENTITY_TYPE,
  STAFF_ENTITY_TYPE,
  TEAM_COVERAGE_ENTITY_TYPE,
  VENDOR_ENTITY_TYPE,
  VendorKeyBuilder,
  WORKFORCE_SETTINGS_ENTITY_TYPE,
} from '../utils/constants/vendor-key-builder';

type Row = Record<string, unknown> & { entityType: string; vendorId: string };

export type AppliedWrite =
  | { kind: 'teamCreated'; vendorId: string; teamId: string }
  | { kind: 'teamChanged'; vendorId: string; teamId: string; revision: number; attributes: string[] };

export interface MigrationReport {
  table: string;
  dryRun: boolean;
  startedAt: string;
  summary: {
    vendors: number;
    defaultTeamsToCreate: number;
    teamsToMarkDefault: number;
    teamsToGetMemberPeriods: number;
    commitmentsToReissue: number;
    exceptions: Record<string, number>;
    applied: number;
    failed: number;
  };
  vendors: VendorMigrationPlan[];
  /** Input of --rollback. */
  applied: AppliedWrite[];
  failed: Array<{ vendorId: string; teamId: string; message: string }>;
}

const READ_TYPES = [
  VENDOR_ENTITY_TYPE, CREW_ENTITY_TYPE, STAFF_ENTITY_TYPE, CAPACITY_COMMITMENT_ENTITY_TYPE, TEAM_COVERAGE_ENTITY_TYPE,
  WORKFORCE_SETTINGS_ENTITY_TYPE,
];

async function readVendors(doc: DynamoDBDocumentClient, table: string, vendorId?: string): Promise<VendorMigrationInput[]> {
  const rows: Row[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new ScanCommand({
      TableName: table,
      ExclusiveStartKey,
      ConsistentRead: true,
      FilterExpression: `entityType IN (${READ_TYPES.map((_, index) => `:t${index}`).join(', ')})${vendorId ? ' AND vendorId = :vendorId' : ''}`,
      ExpressionAttributeValues: {
        ...Object.fromEntries(READ_TYPES.map((type, index) => [`:t${index}`, type])),
        ...(vendorId ? { ':vendorId': vendorId } : {}),
      },
    }));
    rows.push(...((page.Items ?? []) as Row[]));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);

  const byVendor = new Map<string, Row[]>();
  for (const row of rows) byVendor.set(row.vendorId, [...(byVendor.get(row.vendorId) ?? []), row]);
  const vendors: VendorMigrationInput[] = [];
  for (const [id, owned] of [...byVendor].sort(([left], [right]) => left.localeCompare(right))) {
    const of = <T>(type: string) => owned.filter((row) => row.entityType === type) as unknown as T[];
    const [vendor] = of<VendorDdbItem>(VENDOR_ENTITY_TYPE);
    if (!vendor) continue;
    vendors.push({
      vendorId: id,
      createdAt: vendor.createdAt,
      teams: of<CrewDdbItem>(CREW_ENTITY_TYPE),
      staff: new Map(of<StaffDdbItem>(STAFF_ENTITY_TYPE).map((item) => [item.staffId, item])),
      commitments: of<CapacityCommitmentDdbItem>(CAPACITY_COMMITMENT_ENTITY_TYPE),
      coverages: of<TeamCoverageDdbItem>(TEAM_COVERAGE_ENTITY_TYPE),
      settings: { ...DEFAULT_WORKFORCE_SETTINGS, ...(of<Partial<WorkforceSettings>>(WORKFORCE_SETTINGS_ENTITY_TYPE)[0] ?? {}) },
    });
  }
  return vendors;
}

const teamKey = (vendorId: string, teamId: string) => ({ PK: VendorKeyBuilder.vendorPk(vendorId), SK: VendorKeyBuilder.crewSk(teamId) });
const messageOf = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

async function applyPlan(doc: DynamoDBDocumentClient, table: string, plan: VendorMigrationPlan, report: MigrationReport): Promise<void> {
  const attempt = async (teamId: string, write: () => Promise<unknown>, applied: AppliedWrite) => {
    try {
      await write();
      report.applied.push(applied);
    } catch (error) {
      report.failed.push({ vendorId: plan.vendorId, teamId, message: messageOf(error) });
    }
  };
  if (plan.createDefaultTeam) {
    const team = plan.createDefaultTeam;
    await attempt(team.crewId, () => doc.send(new PutCommand({
      TableName: table, Item: team, ConditionExpression: 'attribute_not_exists(PK)',
    })), { kind: 'teamCreated', vendorId: plan.vendorId, teamId: team.crewId });
  }
  for (const change of plan.teamChanges) {
    const attributes = Object.keys(change.set);
    const revision = change.expectedRevision + 1;
    await attempt(change.teamId, () => doc.send(new UpdateCommand({
      TableName: table,
      Key: teamKey(plan.vendorId, change.teamId),
      UpdateExpression: `SET revision = :revision, ${attributes.map((name) => `${name} = :${name}`).join(', ')}`,
      ConditionExpression: `attribute_exists(PK) AND revision = :expected AND ${attributes.map((name) => `attribute_not_exists(${name})`).join(' AND ')}`,
      ExpressionAttributeValues: {
        ':revision': revision,
        ':expected': change.expectedRevision,
        ...Object.fromEntries(Object.entries(change.set).map(([name, value]) => [`:${name}`, value])),
      },
    })), { kind: 'teamChanged', vendorId: plan.vendorId, teamId: change.teamId, revision, attributes });
  }
}

export async function runMigration(input: {
  doc: DynamoDBDocumentClient;
  table: string;
  apply: boolean;
  vendorId?: string;
  now?: Date;
}): Promise<MigrationReport> {
  const now = input.now ?? new Date();
  const vendors = (await readVendors(input.doc, input.table, input.vendorId))
    .map((vendor) => planVendorMigration(vendor, now.toISOString().slice(0, 10)));
  const report: MigrationReport = {
    table: input.table,
    dryRun: !input.apply,
    startedAt: now.toISOString(),
    summary: {
      vendors: vendors.length,
      defaultTeamsToCreate: vendors.filter((plan) => plan.createDefaultTeam).length,
      teamsToMarkDefault: vendors.flatMap((plan) => plan.teamChanges).filter((change) => change.set.isDefault).length,
      teamsToGetMemberPeriods: vendors.flatMap((plan) => plan.teamChanges).filter((change) => change.set.members).length,
      commitmentsToReissue: vendors.flatMap((plan) => plan.reissueCandidates).length,
      exceptions: {},
      applied: 0,
      failed: 0,
    },
    vendors,
    applied: [],
    failed: [],
  };
  for (const { code } of vendors.flatMap((plan) => plan.exceptions)) {
    report.summary.exceptions[code] = (report.summary.exceptions[code] ?? 0) + 1;
  }
  if (input.apply) for (const plan of vendors) await applyPlan(input.doc, input.table, plan, report);
  report.summary.applied = report.applied.length;
  report.summary.failed = report.failed.length;
  return report;
}

/** Undoes only rows nobody has changed since; the others are returned as failed and keep their data. */
export async function rollbackMigration(input: {
  doc: DynamoDBDocumentClient;
  table: string;
  applied: readonly AppliedWrite[];
}): Promise<{ rolledBack: number; failed: MigrationReport['failed'] }> {
  const failed: MigrationReport['failed'] = [];
  let rolledBack = 0;
  for (const write of [...input.applied].reverse()) {
    const target = { TableName: input.table, Key: teamKey(write.vendorId, write.teamId) };
    try {
      await input.doc.send(write.kind === 'teamCreated'
        ? new DeleteCommand({ ...target, ConditionExpression: 'attribute_exists(PK) AND revision = :one', ExpressionAttributeValues: { ':one': 1 } }) as never
        : new UpdateCommand({
          ...target,
          UpdateExpression: `SET revision = :next REMOVE ${write.attributes.join(', ')}`,
          ConditionExpression: 'attribute_exists(PK) AND revision = :applied',
          ExpressionAttributeValues: { ':applied': write.revision, ':next': write.revision + 1 },
        }) as never);
      rolledBack += 1;
    } catch (error) {
      failed.push({ vendorId: write.vendorId, teamId: write.teamId, message: messageOf(error) });
    }
  }
  return { rolledBack, failed };
}

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const table = get('--table');
  if (!table) throw new Error('--table is required');
  const apply = argv.includes('--apply');
  const rollback = get('--rollback');
  if ((apply || rollback) && get('--confirm-table') !== table) {
    throw new Error('Writing needs --confirm-table with the same table name');
  }
  return { table, apply, rollback, vendorId: get('--vendor'), out: get('--out') ?? 'workforce-migration.json' };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  if (args.rollback) {
    const report = JSON.parse(readFileSync(args.rollback, 'utf8')) as MigrationReport;
    if (report.table !== args.table) throw new Error(`The report belongs to table ${report.table}`);
    const result = await rollbackMigration({ doc, table: args.table, applied: report.applied });
    console.log(JSON.stringify(result, null, 2));
    if (result.failed.length > 0) process.exitCode = 1;
    return;
  }
  const report = await runMigration({ doc, table: args.table, apply: args.apply, vendorId: args.vendorId });
  writeFileSync(args.out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ out: args.out, dryRun: report.dryRun, ...report.summary }, null, 2));
  if (report.failed.length > 0) process.exitCode = 1;
}

if (process.argv[1]?.includes('migrate-workforce-capacity')) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
