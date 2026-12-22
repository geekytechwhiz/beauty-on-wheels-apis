import { createHash } from 'crypto';

import type { CapacityManifestLine, CapacityManifestWithLines } from '@api-hub/event-platform';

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

/**
 * One SCHEDULED, UNASSIGNED visit per manifest line. Dates, ordinals and crew come
 * from the sold allocation, never from the clock, so a retry writes identical rows.
 */
export function visitsFromManifest(input: {
  plan: CustomerPlanRecord;
  manifest: CapacityManifestWithLines;
  reservationId: string;
  paidBillingCycles: readonly number[];
  now: string;
}): PackageVisitRecord[] {
  const { plan, manifest, reservationId, paidBillingCycles, now } = input;
  const lines = [...manifest.lines].sort((a, b) => a.ordinal - b.ordinal);
  assertManifestComplete(manifest, lines);
  if (lines.length > 999) {
    throw new BookingError('VISIT_HORIZON_TOO_LARGE', 'Manifest exceeds the per-plan visit ordinal limit', 409, undefined, false);
  }
  const names = new Map((plan.includedServices ?? []).map((entry) => [entry.serviceKey ?? entry.name, entry.name]));
  const sequenceByService = new Map<string, number>();
  return lines.map((line) => {
    const sequence = (sequenceByService.get(line.serviceId) ?? 0) + 1;
    sequenceByService.set(line.serviceId, sequence);
    return {
      visitId: deterministicVisitId(plan.planId, line.occurrenceId, line.serviceDate),
      planId: plan.planId,
      customerId: plan.customerId,
      vendorId: line.vendorId,
      ...operationalSnapshot(plan),
      serviceId: line.serviceId,
      serviceName: names.get(line.serviceId) ?? line.serviceId,
      sequence,
      ordinal: line.ordinal,
      status: PACKAGE_VISIT_STATUS.SCHEDULED,
      serviceDate: line.serviceDate,
      scheduleStartDate: line.serviceDate,
      scheduleEndDate: line.serviceDate,
      assignmentStatus: VISIT_ASSIGNMENT_STATUS.UNASSIGNED,
      durationMinutes: line.requiredCrewMinutes,
      scheduleHistory: [],
      entitlementConsumed: false,
      version: 1,
      createdAt: now,
      updatedAt: now,
      capacityEngine: CAPACITY_ENGINE.V2,
      manifestId: line.manifestId,
      occurrenceId: line.occurrenceId,
      allocationLineId: line.allocationLineId,
      reservationId,
      billingCycle: line.billingCycle,
      entitlementStatus: entitlementFor(line.billingCycle, paidBillingCycles),
      allocatedCrewId: line.crewResourceId,
      capacityPoolId: line.capacityPoolId,
    };
  });
}

function assertManifestComplete(manifest: CapacityManifestWithLines, lines: CapacityManifestLine[]): void {
  const header = manifest.manifest;
  const ordinals = new Set(lines.map((line) => line.ordinal));
  const occurrences = new Set(lines.map((line) => line.occurrenceId));
  const contiguous = lines.every((line, index) => line.ordinal === index + 1);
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
