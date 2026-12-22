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
import { addDays, isCivilDateString } from '../domain/calendar';
import { parseBlockBoundaries } from '../domain/capacity-plan';
import { CONFLICT_STATUS } from '../domain/constants';
import { inventoryHorizon } from '../domain/horizon';
import {
  buildCapacityMigrationAssessment,
  type GeneratedPoolState,
  type ReservationWorkflowHealth,
} from '../domain/migration-assessment';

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

/** Splits a horizon into windows the audit accepts (it bounds ranges by maxQueryDays). */
export function auditWindows(from: string, to: string, maxDays: number): Array<{ fromDate: string; toDate: string }> {
  const windows: Array<{ fromDate: string; toDate: string }> = [];
  let start = from;
  while (start <= to) {
    const end = addDays(start, maxDays - 1);
    const toDate = end < to ? end : to;
    windows.push({ fromDate: start, toDate });
    start = addDays(toDate, 1);
  }
  return windows;
}

async function readGeneratedState(
  table: string,
  poolIds: string[],
  horizon: { from: string; to: string },
  now: Date,
): Promise<{ states: Map<string, GeneratedPoolState>; reservationWorkflows: ReservationWorkflowHealth }> {
  process.env.DYNAMODB_TABLE_NAME = table;
  const { CapacityReservationRepository } = await import('../repositories/capacity-reservation.repository');
  const { ReservationAuditService } = await import('../services/reservation-audit.service');
  const repository = new CapacityReservationRepository();
  const config = loadCapacityInventoryConfig({ ...process.env, CAPACITY_INVENTORY_MODE: 'shadow' });
  const audit = new ReservationAuditService(repository, config, { now: () => now });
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
    const reservationAudit = { bucketsChecked: 0, driftBuckets: 0 };
    if (pool) {
      for (const window of auditWindows(horizon.from, horizon.to, config.maxQueryDays)) {
        const result = await audit.auditPool({ capacityPoolId, ...window }, { recordConflicts: false });
        reservationAudit.bucketsChecked += result.bucketsChecked;
        reservationAudit.driftBuckets += result.drift.length;
      }
    }
    states.set(capacityPoolId, { pool, openConflictCount, reservationAudit });
  }
  const nowIso = now.toISOString();
  const countAll = async (load: (cursor?: string) => Promise<{ items: unknown[]; nextCursor?: string }>) => {
    let total = 0;
    let cursor: string | undefined;
    do {
      const page = await load(cursor);
      total += page.items.length;
      cursor = page.nextCursor;
    } while (cursor);
    return total;
  };
  const reservationWorkflows: ReservationWorkflowHealth = {
    attentionRequired: await countAll((cursor) => repository.listAttentionReservations(100, cursor)),
    overdueWorkflows: (await repository.listDueReservations('work', nowIso, 1_000)).length,
    overdueExpiries: (await repository.listDueReservations('expiry', nowIso, 1_000)).length,
  };
  return { states, reservationWorkflows };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.supply) throw new Error('--supply is required');
  const supplies = parseSupplyFile(readFileSync(args.supply, 'utf8'));
  const config = loadCapacityInventoryConfig({ ...process.env, CAPACITY_INVENTORY_MODE: 'shadow' });
  const now = new Date();
  const today = args.today ?? now.toISOString().slice(0, 10);
  const horizon = inventoryHorizon(today, config);
  const tableState = args.table
    ? await readGeneratedState(args.table, [...new Set(supplies.map((supply) => supply.capacityPoolId))], horizon, now)
    : undefined;
  const report = buildCapacityMigrationAssessment({
    supplies,
    horizon,
    blockBoundaries: parseBlockBoundaries(config.blockBoundaries.join(',')),
    generated: tableState?.states,
    reservationWorkflows: tableState?.reservationWorkflows,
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
