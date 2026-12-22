import type { Context } from 'aws-lambda';

import { capacityInventoryConfig } from '../config';
import { getPackageAvailabilityService } from '../services/package-availability.service';
import { internal } from './capacity-internal';

/*
 * Phase 5 package availability APIs. IAM-invoked Lambdas with no HTTP route:
 * only Service Catalog may invoke `getPackageAvailability`; the vendor view is
 * for the Partner BFF, which must pass the authenticated vendor's id. Requests
 * are bounded (profiles, services, on-demand evaluations) and results are
 * advisory: nothing here reserves capacity or can authorize a sale.
 */

export const getPackageAvailability = internal('getPackageAvailability', (input) => getPackageAvailabilityService().getPackageAvailability(input));

export const getVendorPackageAvailability = internal('getVendorPackageAvailability', (input) =>
  getPackageAvailabilityService().getVendorPackageAvailability(input),
);

export const reconcilePackageAvailability = internal<{ communityId?: unknown; capacityPoolId?: unknown }>(
  'reconcilePackageAvailability',
  (input) => getPackageAvailabilityService().reconcile(input),
);

/** Scheduled: recomputes queued projections under leases; leaves headroom before the Lambda timeout. */
export const processPackageAvailabilityWork = async (_event: unknown, context?: Context) => {
  const remaining = context?.getRemainingTimeInMillis?.() ?? 60_000;
  const budget = Math.max(1_000, remaining - capacityInventoryConfig().availabilityEvaluationBudgetMs - 5_000);
  return getPackageAvailabilityService().processDueWork(budget);
};

/** Scheduled: bounded drift sweep across registered communities, resuming from a persisted cursor. */
export const reconcilePackageAvailabilitySweep = async (_event: unknown, context?: Context) => {
  const remaining = context?.getRemainingTimeInMillis?.() ?? 300_000;
  const budget = Math.max(1_000, remaining - capacityInventoryConfig().availabilityEvaluationBudgetMs - 10_000);
  return getPackageAvailabilityService().reconcileSweep(budget);
};
