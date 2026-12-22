/* eslint-disable mvrx/enforce-platform-logger, no-console */
/**
 * Read-only capacity inventory migration assessment. Never writes to DynamoDB
 * and has no --apply mode. Compares Vendor Service crew-minute supply with the
 * shadow inventory the planner would generate and, with --table, with the
 * pools Availability has already generated (GetItem + Query only, no scans).
 *
 * Supply comes from a file exported by Vendor Service, either a JSON array of
 * VendorCommitmentSupply or a getCapacityCommitmentSupply response
 * ({ data: { items: [{ supply }] } }):
 *
 *   pnpm exec ts-node --esm apps/availability-service/src/capacity-inventory/scripts/assess-capacity-migration.ts \
 *     --supply vendor-supply.json [--table availability-table-dev] [--today 2027-01-04] \
 *     [--out capacity-migration-assessment.json]
 */
import { VendorCommitmentSupplySchema, type VendorCommitmentSupply } from '@api-hub/event-platform';
import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

import { loadCapacityInventoryConfig } from '../config';
import { isCivilDateString } from '../domain/calendar';
import { parseBlockBoundaries } from '../domain/capacity-plan';
import { CONFLICT_STATUS } from '../domain/constants';
import { inventoryHorizon } from '../domain/horizon';
import { buildCapacityMigrationAssessment, type GeneratedPoolState } from '../domain/migration-assessment';

const SupplyFileSchema = z.union([
  z.array(VendorCommitmentSupplySchema),
  z
    .object({ data: z.object({ items: z.array(z.object({ supply: VendorCommitmentSupplySchema.nullable() })) }) })
    .transform((file) => file.data.items.flatMap((item) => (item.supply ? [item.supply] : []))),
]);

export function parseSupplyFile(raw: string): VendorCommitmentSupply[] {
  return SupplyFileSchema.parse(JSON.parse(raw));
}

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  if (argv.includes('--apply')) {
    throw new Error('This assessment is read-only; there is no --apply mode');
  }
  const today = get('--today');
  if (today !== undefined && !isCivilDateString(today)) throw new Error('--today must be YYYY-MM-DD');
  return {
    supply: get('--supply'),
    table: get('--table'),
    today,
    out: get('--out') ?? 'capacity-migration-assessment.json',
  };
}

async function readGeneratedState(table: string, poolIds: string[]): Promise<Map<string, GeneratedPoolState>> {
  process.env.DYNAMODB_TABLE_NAME = table;
  const { CapacityInventoryRepository } = await import('../repositories/capacity-inventory.repository');
  const repository = new CapacityInventoryRepository();
  const states = new Map<string, GeneratedPoolState>();
  for (const capacityPoolId of poolIds) {
    const pool = await repository.getPool(capacityPoolId);
    let openConflictCount = 0;
    let cursor: string | undefined;
    do {
      const page = await repository.listPoolConflicts(capacityPoolId, 100, cursor);
      openConflictCount += page.items.filter((conflict) => conflict.status === CONFLICT_STATUS.OPEN).length;
      cursor = page.nextCursor;
    } while (cursor);
    states.set(capacityPoolId, { pool, openConflictCount });
  }
  return states;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.supply) throw new Error('--supply is required');
  const supplies = parseSupplyFile(readFileSync(args.supply, 'utf8'));
  const config = loadCapacityInventoryConfig({ ...process.env, CAPACITY_INVENTORY_MODE: 'shadow' });
  const now = new Date();
  const today = args.today ?? now.toISOString().slice(0, 10);
  const generated = args.table
    ? await readGeneratedState(args.table, [...new Set(supplies.map((supply) => supply.capacityPoolId))])
    : undefined;
  const report = buildCapacityMigrationAssessment({
    supplies,
    horizon: inventoryHorizon(today, config),
    blockBoundaries: parseBlockBoundaries(config.blockBoundaries.join(',')),
    generated,
    now,
  });
  writeFileSync(args.out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ out: args.out, ...report.totals }, null, 2));
}

const invokedDirectly = process.argv[1]?.includes('assess-capacity-migration');
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
