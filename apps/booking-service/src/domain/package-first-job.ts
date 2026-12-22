import { Booking } from '../types/api-types';
import { CustomerPlanRecord } from '../types/customer-plan.types';

/**
 * First package job commerce linkage: paid/confirmed, no Availability slot yet.
 * bookingDate is the service start date (earliest confirmed slot). Leave it unset
 * until PackageVisit rows are scheduled — do not invent one from payment/activation
 * time. createdAt remains the confirmation instant. GSI1 uses BOOKING#UNSCHEDULED#{id}
 * while planId is set and schedule is absent (see bookingWorkGsi1Sk).
 */
export function buildFirstJobBooking(plan: CustomerPlanRecord, bookingId: string, now: string): Booking {
  const offeringId = plan.offeringId || plan.packageId;
  const totalAmount = plan.pricingSnapshot.totalAmount;
  return {
    id: bookingId,
    reference: `BOW-PKG-${bookingId.slice(0, 8).toUpperCase()}`,
    customerId: plan.customerId,
    vendorId: plan.vendorId,
    ...(plan.branchId ? { branchId: plan.branchId } : {}),
    vehicleId: plan.vehicleId,
    vehicleDetails: {
      bodyCategory: plan.vehicleType,
      type: plan.vehicleType,
    },
    // Package jobs are not on-demand bookings: no serviceIds or Availability slotId.
    serviceIds: [],
    offeringId,
    offeringVersion: plan.pricingSnapshot.packageVersion,
    planId: plan.planId,
    packageId: plan.packageId,
    service: {
      serviceId: offeringId,
      name: plan.packageName || offeringId,
      offeringId,
      durationMinutes: plan.pricingSnapshot.durationMinutes
        ?? ((plan.includedServices ?? []).reduce(
          (sum, entry) => sum + entry.durationMinutes * entry.visitsPerPeriod,
          0,
        ) || 1),
    },
    slotId: '',
    location: plan.location,
    notes: `Package plan first job (visit preference: ${plan.visitWindow.label})`,
    pricingSnapshot: {
      offeringId,
      offeringVersion: plan.pricingSnapshot.packageVersion ?? 1,
      catalogVersion: plan.pricingSnapshot.packageVersion ?? 1,
      vendorPricingVersion: 0,
      baseAmount: totalAmount,
      discountAmount: 0,
      taxAmount: 0,
      totalAmount,
      totalMinor: plan.pricingSnapshot.totalMinor,
      currency: plan.pricingSnapshot.currency,
    },
    totalAmount,
    paymentStatus: 'PAID',
    bookingStatus: 'CONFIRMED',
    createdAt: now,
    updatedAt: now,
  };
}
