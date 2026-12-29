import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';
import { CHECKOUT_METRIC, recordCheckoutMetric } from '../services/checkout-metrics';
import { PAYMENT_ELIGIBILITY, type PackageVisitRecord, type PaymentEligibility } from '../types/package-visit.types';
import { VISIT_ENTITLEMENT_STATUS } from '../types/plan-checkout.types';
import { calendarDateInTimeZone } from './vendor-package-visits';

/**
 * V2 visits carry capacity Availability sold for one date and one crew. Booking
 * must not move that commitment on its own: crew and date moves go through the
 * allocation-transfer saga (VisitTransferService). Cancellation and manual
 * scheduling of V2 visits stay refused until their product rules are decided.
 */
export function isV2Visit(visit: Pick<PackageVisitRecord, 'capacityEngine'>): boolean {
  return visit.capacityEngine === CAPACITY_ENGINE.V2;
}

/** Visits that count toward the customer's entitlement. Legacy visits always count. */
export function entitledVisits(visits: PackageVisitRecord[]): PackageVisitRecord[] {
  return visits.filter((visit) => !isV2Visit(visit) || visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID);
}

/** Whether a visit may be delivered, kept apart from its status: a scheduled visit can still be unpaid. Undefined on legacy visits. */
export function paymentEligibilityOf(
  visit: Pick<PackageVisitRecord, 'capacityEngine' | 'entitlementStatus' | 'scheduleStartDate' | 'serviceDate'>,
  now: Date,
): PaymentEligibility | undefined {
  if (visit.capacityEngine !== CAPACITY_ENGINE.V2) return undefined;
  if (visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID) return PAYMENT_ELIGIBILITY.COVERED;
  if (visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.RELEASED) return PAYMENT_ELIGIBILITY.RELEASED;
  return (visit.scheduleStartDate ?? visit.serviceDate ?? '9999-12-31') <= calendarDateInTimeZone(now) ? PAYMENT_ELIGIBILITY.PAYMENT_REQUIRED : PAYMENT_ELIGIBILITY.PENDING_RENEWAL;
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

/** An allocation transfer holds the visit; delivery and planning changes wait for it to finish. */
export function assertNoPendingTransfer(visit: Pick<PackageVisitRecord, 'pendingTransfer'>): void {
  if (!visit.pendingTransfer) return;
  throw new BookingError(
    'TRANSFER_IN_PROGRESS',
    'An allocation transfer is in progress for this visit; retry when it finishes',
    409,
    'visitId',
    true,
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
