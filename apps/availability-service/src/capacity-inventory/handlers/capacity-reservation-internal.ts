import type { Context } from 'aws-lambda';

import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import { getCapacityReservationRepository } from '../repositories/capacity-reservation.repository';
import { getAllocationMigrationService } from '../services/allocation-migration.service';
import { getAllocationTransferService } from '../services/allocation-transfer.service';
import { AllocationPlanningService, getAllocationPlanningService, requiredText } from '../services/allocation-planning.service';
import { getPackageAvailabilityService } from '../services/package-availability.service';
import { CapacityConflictRecorder } from '../services/capacity-conflicts';
import { getCapacityReservationService } from '../services/capacity-reservation.service';
import { getRenewalCapacityService } from '../services/renewal-capacity.service';
import { getRenewalExtensionService } from '../services/renewal-extension.service';
import { getScheduleRevisionService } from '../services/schedule-revision.service';
import { getReservationAuditService } from '../services/reservation-audit.service';
import { getSupplyFenceService } from '../services/supply-fence.service';
import { capacityInventoryConfig } from '../config';
import { internal } from './capacity-internal';

/*
 * Phase 3 sold-capacity APIs. All are IAM-invoked Lambdas with no HTTP route;
 * reservation writes additionally require CAPACITY_RESERVATION_MODE=nonProduction,
 * which is refused at startup on production stages. No request field can
 * bypass shadow-mode restrictions.
 */

let planningWithFeedback: AllocationPlanningService | undefined;

/** Checkout planning that reports capacity rejections back to package discovery (best effort). */
function planningService(): AllocationPlanningService {
  planningWithFeedback ??= new AllocationPlanningService(undefined, undefined, undefined, undefined, undefined, getPackageAvailabilityService());
  return planningWithFeedback;
}

export const prepareCapacityAllocation = internal('prepareCapacityAllocation', (input) => planningService().prepare(input));

/** Read-only schedule feasibility for Booking's customer quote. */
export const quoteCapacityAllocation = internal('quoteCapacityAllocation', (input) => getAllocationPlanningService().quote(input));

export const getCapacityAllocationManifest = internal<{ manifestId?: unknown }>('getCapacityAllocationManifest', (input) =>
  getAllocationPlanningService().getManifest(input.manifestId),
);

export const holdPlanCapacity = internal('holdPlanCapacity', (input) => getCapacityReservationService().hold(input));

export const confirmPlanCapacity = internal('confirmPlanCapacity', (input) => getCapacityReservationService().confirm(input));

export const releasePlanCapacity = internal('releasePlanCapacity', (input) => getCapacityReservationService().release(input));

/** Phase 4: a paid renewal turns the next renewal-reserved cycle into confirmed capacity. */
export const confirmRenewalCycle = internal('confirmRenewalCycle', (input) => getRenewalCapacityService().confirmCycle(input));

/**
 * Phase 4: gives back renewal-reserved capacity from a billing cycle onwards (lapse, auto-renewal off).
 * With `fromDate` instead of a cycle, a cancelled plan also gives back its paid visits from that date.
 */
export const releaseRenewalCycles = internal<{ reservationId?: unknown; fromDate?: unknown }>('releaseRenewalCycles', (input) =>
  input.fromDate !== undefined ? getRenewalCapacityService().releasePlan(input) : getRenewalCapacityService().releaseCycles(input),
);

/**
 * Keeps an auto-renewing plan reserved through the rolling horizon; adds only cycles that are missing.
 * With `preferredDays`, moves cycles that are already reserved to other weekdays.
 */
export const extendRenewalCycles = internal<{ reservationId?: unknown; preferredDays?: unknown }>('extendRenewalCycles', (input) =>
  input.preferredDays !== undefined ? getScheduleRevisionService().revise(input) : getRenewalExtensionService().extend(input),
);

export const getPlanCapacityReservation = internal<{ reservationId?: unknown; paymentAttemptId?: unknown }>(
  'getPlanCapacityReservation',
  (input) =>
    input.paymentAttemptId !== undefined
      ? getCapacityReservationService().getByPaymentAttempt(input.paymentAttemptId)
      : getCapacityReservationService().get(input.reservationId),
);

export const listPlanCapacityReservations = internal<{ planId?: unknown; limit?: unknown; cursor?: unknown }>(
  'listPlanCapacityReservations',
  (input) =>
    getCapacityReservationService().listForPlan(
      input.planId,
      typeof input.limit === 'number' ? input.limit : undefined,
      typeof input.cursor === 'string' ? input.cursor : undefined,
    ),
);

export const getReservationAllocations = internal<{ reservationId?: unknown }>('getReservationAllocations', (input) =>
  getCapacityReservationService().listAllocations(input.reservationId),
);

export const acquireCapacitySupplyFence = internal('acquireCapacitySupplyFence', (input) => getSupplyFenceService().acquire(input));

export const releaseCapacitySupplyFence = internal('releaseCapacitySupplyFence', (input) => getSupplyFenceService().release(input));

export const migrateReservationAllocation = internal('migrateReservationAllocation', (input) =>
  getAllocationMigrationService().migrate(input),
);

/** Phase 8.4: manager reassignment / reschedule of one confirmed allocation within its pool. */
export const transferReservationAllocation = internal('transferReservationAllocation', (input) =>
  getAllocationTransferService().transfer(input),
);

/** Phase 8.4: crews with free capacity that could take one confirmed allocation on a date. */
export const listAllocationTransferTargets = internal('listAllocationTransferTargets', (input) =>
  getAllocationTransferService().listTargets(input),
);

export const auditCapacityReservations = internal<{
  capacityPoolId?: unknown;
  fromDate?: unknown;
  toDate?: unknown;
  reservationId?: unknown;
}>('auditCapacityReservations', async (input) =>
  input.reservationId !== undefined
    ? { reservationDrift: await getReservationAuditService().auditReservation(input.reservationId) }
    : getReservationAuditService().auditPool(input),
);

export const updateCapacityConflict = internal<{
  capacityPoolId?: unknown;
  conflictId?: unknown;
  action?: unknown;
  actorId?: unknown;
  resolution?: unknown;
}>('updateCapacityConflict', async (input) => {
  const capacityPoolId = requiredText(input.capacityPoolId, 'capacityPoolId');
  const conflictId = requiredText(input.conflictId, 'conflictId');
  const actorId = requiredText(input.actorId, 'actorId');
  const recorder = new CapacityConflictRecorder(getCapacityReservationRepository());
  const now = new Date().toISOString();
  let result;
  if (input.action === 'acknowledge') result = await recorder.acknowledge(capacityPoolId, conflictId, actorId, now);
  else if (input.action === 'resolve') {
    result = await recorder.resolveById(capacityPoolId, conflictId, now, `${actorId}: ${requiredText(input.resolution, 'resolution', 500)}`);
  } else throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, 'action must be "acknowledge" or "resolve"');
  if (!result) throw capacityError(CAPACITY_ERROR.VALIDATION_ERROR, `Conflict ${conflictId} not found`);
  return result;
});

// ---------------------------------------------------------------------------
// Scheduled workers
// ---------------------------------------------------------------------------

/** Scheduled: expires due holds (checkout holds only with a verified payment disposition). */
export const expireCapacityHolds = async () => getCapacityReservationService().expireDue(capacityInventoryConfig().workerBatchSize);

/** Scheduled: resumes or compensates reservation workflows whose lease expired, and clears stale supply fences. */
export const recoverCapacityReservations = async (_event: unknown, _context?: Context) => {
  const batch = capacityInventoryConfig().workerBatchSize;
  const reservations = await getCapacityReservationService().recoverDue(batch);
  const fences = await getSupplyFenceService().recoverExpired(batch);
  return { reservations, fences };
};
