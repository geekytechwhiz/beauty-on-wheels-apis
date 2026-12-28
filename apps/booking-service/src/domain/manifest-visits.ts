import { createHash } from 'crypto';

import type { CapacityManifestLine, CapacityManifestWithLines, CapacityReservationAllocation } from '@api-hub/event-platform';

import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';
import type { CustomerPlanRecord } from '../types/customer-plan.types';
import { VISIT_ENTITLEMENT_STATUS } from '../types/plan-checkout.types';
import { PACKAGE_VISIT_STATUS, VISIT_ASSIGNMENT_STATUS, type PackageVisitRecord } from '../types/package-visit.types';
import { operationalSnapshot } from './package-visit';

/** Same shape as EntityIdGenerator.ServiceVisitId, but a pure function of (plan, occurrence). */
export function deterministicVisitId(planId: string, occurrenceId: string, serviceDate: string): string {
  const digest = createHash('sha256').update(`${planId}|${occurrenceId}`).digest('hex');
  const digits = (BigInt(`0x${digest.slice(0, 32)}`) % 10n ** 24n).toString().padStart(24, '0');
  return `VI-${serviceDate.replace(/-/g, '')}-${digits}`;
}

/** Visit entitlement for a billing cycle given the cycles the customer has paid. */
export function entitlementFor(billingCycle: number, paidBillingCycles: readonly number[]) {
  return paidBillingCycles.includes(billingCycle)
    ? VISIT_ENTITLEMENT_STATUS.PAID
    : VISIT_ENTITLEMENT_STATUS.RENEWAL_RESERVED;
}

/** Recorded as the actor when the sold allocation, not a person, decided the crew. */
export const CAPACITY_ALLOCATION_ACTOR = 'capacityAllocation';

/**
 * One SCHEDULED visit per manifest line, assigned to the crew whose capacity was sold. Dates, ordinals and crew come
 * from the sold allocation, never from the clock, so a retry writes identical rows.
 */
export function visitsFromManifest(input: {
  plan: CustomerPlanRecord;
  manifest: CapacityManifestWithLines;
  reservationId: string;
  paidBillingCycles: readonly number[];
  now: string;
  /** Later cycles continue the plan's visit numbering. */
  firstOrdinal?: number;
}): PackageVisitRecord[] {
  const { plan, manifest, reservationId, paidBillingCycles, now } = input;
  const lines = [...manifest.lines].sort((a, b) => a.ordinal - b.ordinal);
  const firstOrdinal = input.firstOrdinal ?? 1;
  assertManifestComplete(manifest, lines, firstOrdinal);
  const sold = new Map((manifest.manifest.services ?? []).map((service) => [service.serviceId, service]));
  const names = new Map((plan.includedServices ?? []).map((entry) => [entry.serviceKey ?? entry.name, entry.name]));
  const sequenceByService = new Map<string, number>();
  if (firstOrdinal > 1) {
    // Every cycle holds the same visits per service, so numbering continues without reading earlier visits.
    const earlierCycles = Math.min(...lines.map((line) => line.billingCycle)) - 1;
    for (const line of lines) {
      const perCycle = lines.filter((item) => item.serviceId === line.serviceId && item.billingCycle === line.billingCycle).length;
      sequenceByService.set(line.serviceId, earlierCycles * perCycle);
    }
  }
  return lines.map((line) => {
    const sequence = (sequenceByService.get(line.serviceId) ?? 0) + 1;
    sequenceByService.set(line.serviceId, sequence);
    const work = sold.get(line.serviceId);
    return allocatedVisit({
      plan,
      vendorId: line.vendorId,
      serviceName: names.get(line.serviceId) ?? line.serviceId,
      sequence,
      // requiredCrewMinutes counts every simultaneous worker; the visit itself lasts one duration.
      durationMinutes: work?.durationMinutes ?? line.requiredCrewMinutes,
      requiredWorkers: work?.requiredWorkers,
      allocation: { ...line, crewId: line.crewResourceId },
      manifestId: line.manifestId,
      reservationId,
      paidBillingCycles,
      now,
    });
  });
}

/** The one shape of a visit whose crew and date were sold by Availability. */
export function allocatedVisit(input: {
  plan: CustomerPlanRecord;
  /** Owner of the sold capacity. */
  vendorId: string;
  serviceName: string;
  sequence: number;
  durationMinutes: number;
  requiredWorkers?: number;
  allocation: Pick<CapacityReservationAllocation, 'ordinal' | 'occurrenceId' | 'allocationLineId' | 'serviceId' | 'serviceDate' | 'billingCycle' | 'crewId' | 'capacityPoolId'>;
  manifestId?: string;
  reservationId: string;
  paidBillingCycles: readonly number[];
  schedule?: { scheduleId: string; version: number };
  now: string;
}): PackageVisitRecord {
  const { plan, allocation, now } = input;
  return {
    visitId: deterministicVisitId(plan.planId, allocation.occurrenceId, allocation.serviceDate),
    planId: plan.planId,
    customerId: plan.customerId,
    vendorId: input.vendorId,
    ...operationalSnapshot(plan),
    serviceId: allocation.serviceId,
    serviceName: input.serviceName,
    sequence: input.sequence,
    ordinal: allocation.ordinal,
    status: PACKAGE_VISIT_STATUS.SCHEDULED,
    serviceDate: allocation.serviceDate,
    scheduleStartDate: allocation.serviceDate,
    scheduleEndDate: allocation.serviceDate,
    assignmentStatus: VISIT_ASSIGNMENT_STATUS.ASSIGNED,
    crewAssignment: { crewId: allocation.crewId, assignedAt: now, assignedBy: CAPACITY_ALLOCATION_ACTOR },
    durationMinutes: input.durationMinutes,
    ...((input.requiredWorkers ?? 1) > 1 ? { requiredWorkers: input.requiredWorkers } : {}),
    scheduleHistory: [],
    entitlementConsumed: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
    capacityEngine: CAPACITY_ENGINE.V2,
    ...(input.manifestId ? { manifestId: input.manifestId } : {}),
    occurrenceId: allocation.occurrenceId,
    allocationLineId: allocation.allocationLineId,
    reservationId: input.reservationId,
    billingCycle: allocation.billingCycle,
    entitlementStatus: entitlementFor(allocation.billingCycle, input.paidBillingCycles),
    allocatedCrewId: allocation.crewId,
    capacityPoolId: allocation.capacityPoolId,
    ...(input.schedule
      ? {
          planScheduleId: input.schedule.scheduleId,
          scheduleVersion: input.schedule.version,
          originalOccurrenceDate: allocation.serviceDate,
        }
      : {}),
  };
}

function assertManifestComplete(manifest: CapacityManifestWithLines, lines: CapacityManifestLine[], firstOrdinal: number): void {
  const header = manifest.manifest;
  const ordinals = new Set(lines.map((line) => line.ordinal));
  const occurrences = new Set(lines.map((line) => line.occurrenceId));
  const contiguous = lines.every((line, index) => line.ordinal === index + firstOrdinal);
  if (
    lines.length !== header.lineCount
    || ordinals.size !== lines.length
    || occurrences.size !== lines.length
    || !contiguous
    || lines.some((line) => line.manifestId !== header.manifestId)
  ) {
    throw new BookingError(
      'MANIFEST_INCOMPLETE',
      `Manifest ${header.manifestId} returned ${lines.length} of ${header.lineCount} lines`,
      503,
      undefined,
      true,
    );
  }
}
