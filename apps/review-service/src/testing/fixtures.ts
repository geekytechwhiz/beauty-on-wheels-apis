import type { VisitFacts } from '../domain/models';

const HOUR = 60 * 60 * 1000;
export const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

export function visitFacts(overrides: Partial<VisitFacts> = {}): VisitFacts {
  return {
    visitId: 'visit-1',
    planId: 'plan-1',
    customerId: 'customer-1',
    vendorId: 'vendor-secret',
    packageId: 'package-1',
    offeringId: 'offering-1',
    serviceId: 'exterior-wash',
    serviceName: 'Exterior wash',
    categoryId: 'category-1',
    communityId: 'community-1',
    vehicleId: 'vehicle-1',
    vehicleLabel: 'Honda City',
    visitWindowId: 'window-1',
    visitWindowLabel: 'Morning',
    serviceLocalDate: '2026-01-05',
    serviceTimezone: 'Asia/Kolkata',
    status: 'COMPLETED',
    completedAt: hoursAgo(1),
    validationStatus: 'pendingReview',
    paid: true,
    crewId: 'crew-secret',
    actualStaffIds: ['staff-secret'],
    sourceVersion: 5,
    ...overrides,
  };
}
