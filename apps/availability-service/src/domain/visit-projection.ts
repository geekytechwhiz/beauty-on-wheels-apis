import type { ServiceVisitSnapshot } from '@api-hub/event-platform';

export interface VisitProjection {
  vendorId: string;
  visitId: string;
  configurationVersion: number;
  status: ServiceVisitSnapshot['status'];
  name: string;
  deliveryModel: ServiceVisitSnapshot['deliveryModel'];
  location: ServiceVisitSnapshot['location'];
  timezone: string;
  windows: ServiceVisitSnapshot['windows'];
  serviceIds: string[];
  services: ServiceVisitSnapshot['services'];
  staffIds: string[];
  effectiveFrom: string;
  effectiveUntil?: string | null;
  occurredAt: string;
}
