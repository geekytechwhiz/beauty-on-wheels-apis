/* eslint-disable no-console -- one-off operator script */
/**
 * Moves paid V2 plans whose visits were all written at purchase to the rolling 30-day generator.
 * Existing visits are never changed or deleted: they are matched to their reservation and kept.
 *
 *   DYNAMODB_TABLE_NAME=<table> [other Booking settings] pnpm exec tsx \
 *     apps/booking-service/src/scripts/migrate-rolling-generation.ts \
 *     --table <table> (--plan <planId> | --community <communityId> | --all) \
 *     [--limit 100] [--cursor <from the last report>] [--revert] [--apply --confirm-table <table>]
 *
 * Without --apply nothing is written and the report says what would happen. A plan that contradicts its
 * reservation is reported as needsReview and left as it is. Plans of the old engine are notEligible.
 *
 * Rollback: --revert writes every reserved visit that has no record yet and hands the plan back to the
 * old behaviour. It deletes nothing, so it is safe to run and to run again.
 *
 * Needs AWS credentials that may read and write the Booking table and invoke Availability's
 * getReservationAllocations and getCapacityAllocationManifest.
 */
import { VISIT_GENERATION_STRATEGY } from '../types/plan-schedule.types';
import type { CustomerPlansRepository } from '../repositories/customer-plans.repository';
import { getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import type { AdoptionReport, PlanRollingAdoptionService } from '../services/plan-rolling-adoption.service';
import { getPlanRollingAdoptionService } from '../services/plan-rolling-adoption.service';

const PARALLEL = 4;
const PAGE = 100;

export interface MigrationOptions {
  planId?: string;
  communityId?: string;
  limit: number;
  cursor?: string;
  revert: boolean;
  apply: boolean;
}

export interface MigrationReport {
  dryRun: boolean;
  action: 'adopt' | 'revert';
  examined: number;
  counts: Record<string, number>;
  /** Everything except plans already in the wanted state. */
  plans: Array<Omit<Partial<AdoptionReport>, 'outcome'> & { planId: string; outcome: string }>;
  failed: Array<{ planId: string; message: string }>;
  /** Pass as --cursor to go on. Absent when every plan was seen. */
  nextCursor?: string;
}

export async function migrateRollingGeneration(
  deps: {
    plans: Pick<CustomerPlansRepository, 'getPlan' | 'listAllPlansPage'>;
    adoption: Pick<PlanRollingAdoptionService, 'adopt' | 'revert'>;
  },
  options: MigrationOptions,
): Promise<MigrationReport> {
  const { planIds, nextCursor } = await select(deps.plans, options);
  const report: MigrationReport = {
    dryRun: !options.apply,
    action: options.revert ? 'revert' : 'adopt',
    examined: planIds.length,
    counts: {},
    plans: [],
    failed: [],
    ...(nextCursor ? { nextCursor } : {}),
  };
  for (let i = 0; i < planIds.length; i += PARALLEL) {
    await Promise.all(planIds.slice(i, i + PARALLEL).map(async (planId) => {
      try {
        const result = options.revert ? await revertOne(deps, planId, options.apply) : await deps.adoption.adopt(planId, { apply: options.apply });
        report.counts[result.outcome] = (report.counts[result.outcome] ?? 0) + 1;
        if (result.outcome !== 'alreadyRolling' && result.outcome !== 'notRolling') report.plans.push(result);
      } catch (error) {
        report.failed.push({ planId, message: error instanceof Error ? error.message : String(error) });
      }
    }));
  }
  return report;
}

async function revertOne(
  deps: Parameters<typeof migrateRollingGeneration>[0],
  planId: string,
  apply: boolean,
): Promise<MigrationReport['plans'][number]> {
  const plan = await deps.plans.getPlan(planId, { consistent: true });
  if (plan?.generationStrategy !== VISIT_GENERATION_STRATEGY.ROLLING_GENERATION_V2) return { planId, outcome: 'notRolling' };
  if (!apply) return { planId, outcome: 'wouldRevert' };
  const { created } = await deps.adoption.revert(planId);
  return { planId, outcome: 'reverted', missingVisits: created };
}

async function select(plans: Pick<CustomerPlansRepository, 'listAllPlansPage'>, options: MigrationOptions): Promise<{ planIds: string[]; nextCursor?: string }> {
  if (options.planId) return { planIds: [options.planId] };
  const planIds: string[] = [];
  let startKey = options.cursor ? JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8')) as Record<string, unknown> : undefined;
  for (;;) {
    const page = await plans.listAllPlansPage({ limit: PAGE, ...(startKey ? { exclusiveStartKey: startKey } : {}) });
    for (const { record, resumeKey } of page.items) {
      if (options.communityId && record.location?.communityId !== options.communityId) continue;
      planIds.push(record.planId);
      if (planIds.length >= options.limit) return { planIds, nextCursor: Buffer.from(JSON.stringify(resumeKey), 'utf8').toString('base64url') };
    }
    if (!page.lastEvaluatedKey) return { planIds };
    startKey = page.lastEvaluatedKey;
  }
}

export function parseArguments(argv: readonly string[], env: NodeJS.ProcessEnv): MigrationOptions {
  const value = (name: string) => { const at = argv.indexOf(name); return at < 0 ? undefined : argv[at + 1]; };
  const table = value('--table');
  if (!table) throw new Error('--table is required');
  if (env.DYNAMODB_TABLE_NAME !== table) throw new Error('--table must equal DYNAMODB_TABLE_NAME');
  const planId = value('--plan');
  const communityId = value('--community');
  if ([planId, communityId, argv.includes('--all') || undefined].filter(Boolean).length !== 1) throw new Error('Choose one of --plan, --community or --all');
  const apply = argv.includes('--apply');
  if (apply && value('--confirm-table') !== table) throw new Error('--apply needs --confirm-table with the same table');
  const limit = Number(value('--limit') ?? 100);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('--limit must be from 1 to 1000');
  const cursor = value('--cursor');
  return { ...(planId ? { planId } : {}), ...(communityId ? { communityId } : {}), limit, ...(cursor ? { cursor } : {}), revert: argv.includes('--revert'), apply };
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2), process.env);
  const report = await migrateRollingGeneration({ plans: getCustomerPlansRepository(), adoption: getPlanRollingAdoptionService() }, options);
  console.log(JSON.stringify(report, null, 2));
  if (report.failed.length > 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
