import type { VendorCapacityReadiness } from '../clients/availability-internal.client';
import type {
  CapacityCommitment,
  CommunityLabel,
  ManagerIssue,
  ManagerPlanningPage,
  ManagerVisit,
  SchedulingCrew,
} from '../clients/partner-internal.client';

/**
 * Same rule Booking applies to its blocked counts. Re-checked here so a
 * Booking deployment that still projects resolved blockers cannot block a visit.
 */
export function isActiveBlocker(
  issue: Pick<ManagerIssue, 'blocksVisit' | 'status'>,
): boolean {
  return issue.blocksVisit === true && issue.status !== 'RESOLVED';
}

export type SectionAvailability = {
  available: boolean;
  reason?: 'DEPENDENCY_UNAVAILABLE' | 'NOT_SUPPORTED';
  sourceAsOf?: string;
};

export function labelMap(
  communities: readonly CommunityLabel[] | undefined,
): Map<string, string> {
  return new Map(
    (communities ?? []).map((community) => [
      community.communityId,
      community.name,
    ]),
  );
}

export function crewMap(
  crews: readonly SchedulingCrew[] | undefined,
): Map<string, SchedulingCrew> {
  return new Map((crews ?? []).map((crew) => [crew.crewId, crew]));
}

export function visitView(
  visit: ManagerVisit,
  communities: ReadonlyMap<string, string>,
  crews: ReadonlyMap<string, SchedulingCrew>,
) {
  const crew = visit.crewId ? crews.get(visit.crewId) : undefined;
  return {
    visitId: visit.visitId,
    planId: visit.planId,
    date: visit.date,
    status: visit.status,
    ...(visit.statusAt ? { statusAt: visit.statusAt } : {}),
    ...(visit.reviewStatus ? { reviewStatus: visit.reviewStatus } : {}),
    ...(visit.parkingBay ? { parkingBay: visit.parkingBay } : {}),
    assignmentStatus: visit.crewId
      ? ('ASSIGNED' as const)
      : ('UNASSIGNED' as const),
    ...(visit.communityId
      ? {
          community: {
            communityId: visit.communityId,
            ...(communities.get(visit.communityId)
              ? { displayName: communities.get(visit.communityId) }
              : {}),
          },
        }
      : {}),
    ...(visit.visitWindowId
      ? {
          visitWindow: {
            visitWindowId: visit.visitWindowId,
            ...(visit.visitWindowName
              ? { displayName: visit.visitWindowName }
              : {}),
            ...(visit.window?.startTime
              ? { startTime: visit.window.startTime }
              : {}),
            ...(visit.window?.endTime ? { endTime: visit.window.endTime } : {}),
          },
        }
      : {}),
    ...(visit.crewId
      ? {
          crew: {
            crewId: visit.crewId,
            ...(crew?.name ? { displayName: crew.name } : {}),
            ...(crew?.vanLabel ? { vanLabel: crew.vanLabel } : {}),
          },
        }
      : {}),
    vehicle: visit.vehicle ?? {},
    service: visit.service,
  };
}

export function commitmentQuantityForDate(
  commitments: readonly CapacityCommitment[] | undefined,
  date: string,
  communityId?: string,
  visitWindow?: { startTime?: string; endTime?: string },
): number | null {
  const applicable = commitmentsForDate(
    commitments,
    date,
    communityId,
    visitWindow,
  );
  if (!applicable) return null;
  return applicable.reduce(
    (total, commitment) => total + commitment.quantity,
    0,
  );
}

/**
 * The Vendor endpoint returns the full commitment history. Keep only records
 * that hold supply on this calendar date; a recurring commitment is not in
 * effect on omitted weekdays, and CANCELLED records have released capacity.
 */
export function commitmentsForDate(
  commitments: readonly CapacityCommitment[] | undefined,
  date: string,
  communityId?: string,
  visitWindow?: { startTime?: string; endTime?: string },
): CapacityCommitment[] | null {
  if (!commitments) return null;
  const dayOfWeek = weekdayForDate(date);
  return commitments
    .filter((commitment) => isCapacityHoldingStatus(commitment.status))
    .filter(
      (commitment) =>
        date >= commitment.window.startDate &&
        date <= commitment.window.endDate,
    )
    .filter(
      (commitment) =>
        !commitment.window.daysOfWeek?.length ||
        commitment.window.daysOfWeek.includes(dayOfWeek),
    )
    .filter(
      (commitment) => !communityId || commitment.communityId === communityId,
    )
    .filter(
      (commitment) =>
        !visitWindow?.startTime ||
        commitment.window.dailyWindow.startTime === visitWindow.startTime,
    )
    .filter(
      (commitment) =>
        !visitWindow?.endTime ||
        commitment.window.dailyWindow.endTime === visitWindow.endTime,
    );
}

function isCapacityHoldingStatus(status: string): boolean {
  return (
    status === 'ACTIVE' || status === 'CHANGE_PENDING' || status === 'REDUCED'
  );
}

function weekdayForDate(date: string): string {
  return [
    'SUNDAY',
    'MONDAY',
    'TUESDAY',
    'WEDNESDAY',
    'THURSDAY',
    'FRIDAY',
    'SATURDAY',
  ][new Date(`${date}T00:00:00Z`).getUTCDay()]!;
}

/**
 * Vendor owns roster eligibility and a per-crew daily visit limit. That limit is a
 * legacy visit count, not crew minutes, so it is labelled as such and must not be
 * compared with minute workloads. Inactive or understaffed crews are excluded.
 */
export function configuredCrewCapacity(
  crews: readonly SchedulingCrew[] | undefined,
) {
  if (!crews)
    return {
      status: 'UNAVAILABLE' as const,
      reason: 'DEPENDENCY_UNAVAILABLE' as const,
    };
  const eligibleCrews = crews.filter(
    (crew) => crew.availabilityStatus === 'AVAILABLE',
  );
  const legacyVisitLimitPerDay = eligibleCrews.reduce(
    (total, crew) => total + crew.capacityPerDay,
    0,
  );
  return {
    status: 'AVAILABLE' as const,
    eligibleCrewCount: eligibleCrews.length,
    unavailableCrewCount: crews.length - eligibleCrews.length,
    legacyVisitLimitPerDay,
    /** @deprecated Same value as legacyVisitLimitPerDay; a visit count, not time. */
    capacityPerDay: legacyVisitLimitPerDay,
    capacityUnit: 'legacyVisitLimit' as const,
  };
}

/**
 * Crew-minute operational capacity for one planning scope. Supply comes from
 * Availability V2 buckets; workload comes from Booking. Unknown values are
 * reported as unavailable (or null), never as zero.
 */
export function crewMinuteCapacity(
  readiness: VendorCapacityReadiness | undefined,
  workload: ManagerPlanningPage['capacityWorkload'],
) {
  if (!readiness)
    return {
      status: 'UNAVAILABLE' as const,
      reason: 'DEPENDENCY_UNAVAILABLE' as const,
      unit: 'minutes' as const,
    };
  if (readiness.pools.length === 0)
    return {
      status: 'UNAVAILABLE' as const,
      reason: 'NOT_SUPPORTED' as const,
      readinessStatus: readiness.status,
      unit: 'minutes' as const,
    };
  const supply = readiness.pools.reduce(
    (totals, pool) => ({
      sellableMinutes: totals.sellableMinutes + pool.readiness.totals.sellableMinutes,
      heldMinutes: totals.heldMinutes + pool.readiness.totals.heldMinutes,
      soldMinutes: totals.soldMinutes + pool.readiness.totals.soldMinutes,
      renewalReservedMinutes:
        totals.renewalReservedMinutes + pool.readiness.totals.renewalReservedMinutes,
      availableMinutes: totals.availableMinutes + pool.readiness.totals.availableMinutes,
      deficitMinutes: totals.deficitMinutes + pool.readiness.totals.deficitMinutes,
    }),
    {
      sellableMinutes: 0,
      heldMinutes: 0,
      soldMinutes: 0,
      renewalReservedMinutes: 0,
      availableMinutes: 0,
      deficitMinutes: 0,
    },
  );
  const minutes = workloadMinutes(workload);
  return {
    status: 'AVAILABLE' as const,
    unit: 'minutes' as const,
    source: 'availabilityV2' as const,
    readinessStatus: readiness.status,
    reasonCodes: readiness.reasonCodes,
    ...supply,
    scheduledWorkloadMinutes: minutes?.scheduledWorkloadMinutes ?? null,
    assignedWorkloadMinutes: minutes?.assignedWorkloadMinutes ?? null,
    unassignedWorkloadMinutes: minutes?.unassignedWorkloadMinutes ?? null,
    renewalReservedWorkloadMinutes: minutes?.renewalReservedWorkloadMinutes ?? null,
  };
}

function workloadMinutes(workload: ManagerPlanningPage['capacityWorkload']) {
  if (workload?.unit !== 'minutes') return undefined;
  const values = [
    workload.scheduledWorkloadMinutes,
    workload.assignedWorkloadMinutes,
    workload.unassignedWorkloadMinutes,
    workload.renewalReservedWorkloadMinutes,
  ];
  if (!values.every((value) => typeof value === 'number' && Number.isInteger(value) && value >= 0))
    return undefined;
  return workload as Required<Pick<NonNullable<ManagerPlanningPage['capacityWorkload']>,
    'scheduledWorkloadMinutes' | 'assignedWorkloadMinutes' | 'unassignedWorkloadMinutes' | 'renewalReservedWorkloadMinutes'>>;
}

/** The unavailable shape is unchanged from before Vendor supplied contacts. */
export function pointOfContactView(crew: SchedulingCrew | undefined) {
  const contact = crew?.pointOfContact;
  if (!contact?.staffId || !contact.name)
    return { status: 'UNAVAILABLE' as const, reason: 'NOT_SUPPORTED' as const };
  return {
    status: 'AVAILABLE' as const,
    staffId: contact.staffId,
    displayName: contact.name,
    ...(contact.phoneNumber ? { phoneNumber: contact.phoneNumber } : {}),
    source: contact.source,
  };
}

export function members(crew: SchedulingCrew | undefined) {
  return (crew?.staff ?? []).map((member) => ({
    staffId: member.staffId,
    ...(member.name ? { displayName: member.name } : {}),
    status: member.status,
  }));
}
