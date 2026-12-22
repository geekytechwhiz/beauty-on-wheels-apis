import type { Context } from 'aws-lambda';

import { getCapacityReconciliationService } from '../services/capacity-reconciliation.service';
import { getCapacityWorkersService } from '../services/capacity-workers.service';

function remainingTime(context?: Pick<Context, 'getRemainingTimeInMillis'>): () => number {
  return () => context?.getRemainingTimeInMillis?.() ?? 60_000;
}

/** Scheduled: resumes pending, yielded, retry-scheduled and lease-expired generation jobs. */
export const runCapacityGenerationWorker = async (_event: unknown, context?: Context) => {
  const results = await getCapacityWorkersService().runDueGenerations(remainingTime(context));
  return { processed: results.length, results };
};

/** Scheduled: requests a new revision for pools whose local day has rolled over. */
export const extendCapacityHorizon = async () => {
  const requested = await getCapacityWorkersService().extendHorizons();
  return { requested: requested.length };
};

/** Scheduled: compares pools with stalled commitment versions against Vendor Service. */
export const reconcileCapacityInventorySweep = async () => {
  const reports = await getCapacityReconciliationService().sweep();
  return { reconciled: reports.length };
};
