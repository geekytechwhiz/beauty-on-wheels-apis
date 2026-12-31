import { NotFoundError } from '@api-hub/utils';

import { isV2Visit } from '../domain/v2-visit-rules';
import { CustomerPlansRepository, getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import { ReviewsRepository, getReviewsRepository } from '../repositories/reviews.repository';
import type { CustomerPlanRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { VISIT_ENTITLEMENT_STATUS } from '../types/plan-checkout.types';

const DEFAULT_TIMEZONE = 'Asia/Kolkata';

/** What was delivered, by whom, and whether it was paid. For other services only, never for a client. */
export interface VisitExecutionSnapshot {
  visitId: string;
  planId: string;
  customerId: string;
  vendorId: string;
  packageId: string;
  offeringId: string;
  serviceId: string;
  serviceName: string;
  categoryId?: string;
  communityId?: string;
  vehicleId: string;
  /** Brand and model, or the vehicle type. Never the registration number. */
  vehicleLabel: string;
  visitWindowId?: string;
  visitWindowLabel?: string;
  serviceLocalDate?: string;
  serviceTimezone: string;
  status: PackageVisitRecord['status'];
  completedAt?: string;
  validationStatus?: PackageVisitRecord['validationStatus'];
  paid: boolean;
  crewId?: string;
  actualStaffIds: string[];
  /** Set when Booking already holds a customer review of this visit. */
  bookingReviewId?: string;
  sourceVersion: number;
}

/**
 * Crew members who worked on the visit. A place that still has an expiry was never started.
 * `startedBy` and `completedBy` can be a manager, so they count only when they belonged to the assigned crew.
 */
export function actualStaffIds(visit: Pick<PackageVisitRecord, 'claims' | 'crewAssignment' | 'startedBy' | 'completedBy'>): string[] {
  const crew = new Set(visit.crewAssignment?.assignedStaffIds ?? []);
  const actors = [visit.startedBy, visit.completedBy].filter((id): id is string => Boolean(id && crew.has(id)));
  const claimed = (visit.claims ?? []).filter((claim) => !claim.expiresAt).map((claim) => claim.staffId);
  return [...new Set([...claimed, ...actors])].sort();
}

export function toVisitExecutionSnapshot(
  plan: CustomerPlanRecord,
  visit: PackageVisitRecord,
  bookingReviewId?: string,
): VisitExecutionSnapshot {
  const included = plan.includedServices.find(
    (service) => service.serviceKey === visit.serviceId || service.name === visit.serviceName,
  );
  return {
    visitId: visit.visitId,
    planId: visit.planId,
    customerId: visit.customerId,
    vendorId: visit.vendorId,
    packageId: plan.packageId,
    offeringId: plan.offeringId,
    serviceId: visit.serviceId,
    serviceName: visit.serviceName,
    categoryId: included?.categoryId,
    communityId: visit.communityId ?? plan.location.communityId,
    vehicleId: visit.vehicleId ?? plan.vehicleId,
    vehicleLabel: visit.vehicleDisplayName ?? plan.vehicleDisplayName ?? visit.vehicleType ?? plan.vehicleType,
    visitWindowId: visit.visitWindowId ?? plan.visitWindowId,
    visitWindowLabel: visit.visitWindowName ?? plan.visitWindow.label,
    serviceLocalDate: visit.schedule?.date ?? visit.scheduleStartDate ?? visit.serviceDate,
    serviceTimezone:
      visit.schedule?.timezone ?? visit.visitWindowSnapshot?.timezone ?? plan.visitWindow.timezone ?? DEFAULT_TIMEZONE,
    status: visit.status,
    completedAt: visit.completedAt,
    validationStatus: visit.validationStatus,
    paid: isV2Visit(visit)
      ? visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID
      : plan.paymentStatus === 'PAID',
    crewId: visit.crewAssignment?.crewId,
    actualStaffIds: actualStaffIds(visit),
    bookingReviewId,
    sourceVersion: visit.version,
  };
}

export class VisitExecutionSnapshotService {
  constructor(
    private readonly plans: Pick<CustomerPlansRepository, 'getVisit' | 'getVisitByKey' | 'getPlan'> = getCustomerPlansRepository(),
    private readonly reviews: Pick<ReviewsRepository, 'getReviewForVisit'> = getReviewsRepository(),
  ) {}

  /** The index only locates the visit. The visit and plan are then read with strong consistency. */
  async get(input: { planId: string; visitId: string }): Promise<VisitExecutionSnapshot> {
    const located = await this.plans.getVisit(input.planId, input.visitId);
    if (!located) throw new NotFoundError('Visit not found');
    const [visit, plan, review] = await Promise.all([
      this.plans.getVisitByKey(located.planId, located.ordinal, located.visitId),
      this.plans.getPlan(located.planId, { consistent: true }),
      this.reviews.getReviewForVisit(located.visitId, { consistent: true }),
    ]);
    if (!visit || !plan) throw new NotFoundError('Visit not found');
    return toVisitExecutionSnapshot(plan, visit, review?.reviewId);
  }
}

let service: VisitExecutionSnapshotService | undefined;

export function getVisitExecutionSnapshotService(): VisitExecutionSnapshotService {
  service ??= new VisitExecutionSnapshotService();
  return service;
}
