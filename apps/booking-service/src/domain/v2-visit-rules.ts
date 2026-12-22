import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';
import { CHECKOUT_METRIC, recordCheckoutMetric } from '../services/checkout-metrics';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { VISIT_ENTITLEMENT_STATUS } from '../types/plan-checkout.types';

/**
 * V2 visits carry capacity Availability sold for one date and one crew. Booking
 * must not move that commitment on its own: date moves and cancellations need an
 * allocation transfer from Availability, which is not supplied yet.
 */
export function isV2Visit(visit: Pick<PackageVisitRecord, 'capacityEngine'>): boolean {
  return visit.capacityEngine === CAPACITY_ENGINE.V2;
}

/** Visits that count toward the customer's entitlement. Legacy visits always count. */
export function entitledVisits(visits: PackageVisitRecord[]): PackageVisitRecord[] {
  return visits.filter((visit) => !isV2Visit(visit) || visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID);
}

/** Start and complete deliver service: only a paid entitlement may be delivered. */
export function assertVisitDeliverable(visit: PackageVisitRecord): void {
  if (!isV2Visit(visit) || visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID) return;
  recordCheckoutMetric(CHECKOUT_METRIC.UNPAID_VISIT_BLOCKED);
  throw new BookingError(
    'VISIT_ENTITLEMENT_UNPAID',
    'This visit belongs to a billing cycle that has not been paid',
    409,
    'visitId',
    false,
  );
}

/** Crew assignment must keep the sold crew and the sold date. */
export function assertV2AssignmentAllowed(
  visit: PackageVisitRecord,
  command: { crewId: string; scheduleStartDate: string; scheduleEndDate: string },
): void {
  if (!isV2Visit(visit)) return;
  assertVisitDeliverable(visit);
  if (visit.allocatedCrewId && command.crewId !== visit.allocatedCrewId) {
    recordCheckoutMetric(CHECKOUT_METRIC.CREW_CONFLICT);
    throw new BookingError(
      'CREW_ASSIGNMENT_CONFLICT',
      'Capacity for this visit was sold on a different crew; reassignment needs an allocation transfer',
      409,
      'crewId',
      false,
    );
  }
  const serviceDate = visit.serviceDate;
  if (serviceDate && (command.scheduleStartDate > serviceDate || command.scheduleEndDate < serviceDate)) {
    throw transferUnsupported('schedule');
  }
}

/** Reschedule, cancel and manual schedule would move or drop sold capacity. */
export function assertV2CommitmentUnchanged(visit: PackageVisitRecord, action: 'schedule' | 'reschedule' | 'cancel'): void {
  if (isV2Visit(visit)) throw transferUnsupported(action);
}

function transferUnsupported(action: string): BookingError {
  return new BookingError(
    'ALLOCATION_TRANSFER_NOT_SUPPORTED',
    `Cannot ${action} this visit: its capacity allocation cannot be moved yet; the original commitment is unchanged`,
    409,
    'visitId',
    false,
  );
}
