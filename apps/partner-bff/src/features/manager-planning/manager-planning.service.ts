import { ValidationError } from '@api-hub/utils';

import type {
  AvailabilityInternalClient,
  VendorCapacityReadiness,
  VendorStaffAvailability,
} from '../../clients/availability-internal.client';
import type {
  ManagerPlanningPage,
  PartnerActor,
  PartnerInternalClient,
  SchedulingCrew,
  VendorManagerData,
} from '../../clients/partner-internal.client';
import {
  requireManagerDate,
  todayInOperationsTimeZone,
} from '../../shared/time';
import {
  commitmentQuantityForDate,
  commitmentsForDate,
  configuredCrewCapacity,
  crewMap,
  crewMinuteCapacity,
  labelMap,
  members,
  pointOfContactView,
  visitView,
  type SectionAvailability,
} from '../manager-shared';

export type PlanningTab = 'unassigned' | 'assigned' | 'availability';
export interface ManagerPlanningQuery {
  date: string;
  visitWindowId?: string;
  communityId?: string;
  tab: PlanningTab;
  pageSize: number;
  cursor?: string;
}

export interface ManagerPlanningResponse {
  schemaVersion: '1.0';
  asOf: string;
  timezone: string;
  timezoneSource?: 'SCHEDULE' | 'DEFAULT';
  appliedFilters: ManagerPlanningQuery;
  freshness: { booking: string; vendor?: string };
  sections: Record<string, SectionAvailability>;
  data: {
    counts: ManagerPlanningPage['counts'];
    tab: PlanningTab;
    items: Array<Record<string, unknown>>;
    capacity: Record<string, unknown>;
  };
  pagination: {
    nextCursor: string | null;
    hasMore: boolean;
    total: null;
    totalAvailability: 'unavailable';
  };
}

export class ManagerPlanningService {
  constructor(
    private readonly client: PartnerInternalClient,
    private readonly now: () => Date = () => new Date(),
    private readonly availability?: AvailabilityInternalClient,
  ) {}

  async get(
    actor: PartnerActor,
    query: ManagerPlanningQuery,
  ): Promise<ManagerPlanningResponse> {
    const [planningResult, vendorResult] = await Promise.allSettled([
      this.client.readBooking(actor, 'planning', query),
      this.client.readVendor(actor, {
        includeCrews: true,
        includeCommitments: true,
      }),
    ]);
    if (planningResult.status === 'rejected') throw planningResult.reason;
    // Booking's planning read is owner-or-admin; staff data loads only after it succeeds.
    const [readinessResult, staffResult] = await Promise.allSettled([
      this.readiness(actor, query),
      query.tab === 'availability' ? this.staffAvailability(actor, query) : Promise.resolve(undefined),
    ]);
    const readiness = readinessResult.status === 'fulfilled' ? readinessResult.value : undefined;
    const staffAvailability = staffResult.status === 'fulfilled' ? staffResult.value : undefined;
    const staffDay = staffAvailability?.days.find((day) => day.date === query.date);
    const planning = planningResult.value as ManagerPlanningPage;
    const vendor =
      vendorResult.status === 'fulfilled'
        ? (vendorResult.value as VendorManagerData)
        : undefined;
    const communityIds = [
      ...new Set(
        planning.items
          .map((item) => item.communityId)
          .filter(Boolean) as string[],
      ),
    ];
    let labels: VendorManagerData | undefined;
    try {
      if (communityIds.length)
        labels = await this.client.readVendor(actor, { communityIds });
    } catch {
      // Label lookup is enrichment only.
    }
    const crews = crewMap(vendor?.crews);
    const communityLabels = labelMap(labels?.communities);
    const configuredCapacity = configuredCrewCapacity(vendor?.crews);
    const effectiveOperationalCapacity = crewMinuteCapacity(
      readiness,
      planning.capacityWorkload,
    );
    const commitmentsAvailable =
      Boolean(vendor?.commitments) &&
      !vendor?.unavailableSections?.includes('commitments');
    const items =
      query.tab === 'availability'
        ? (vendor?.crews ?? []).map((crew) => ({
            crewId: crew.crewId,
            displayName: crew.name,
            vanLabel: crew.vanLabel,
            members: membersWithDay(crew, staffDay),
            datedAvailabilityConfirmation: crewDayConfirmation(crew, staffDay, query.date),
            // Roster eligibility from Vendor (not dated confirmation).
            availabilityStatus: crew.availabilityStatus,
            pointOfContact: pointOfContactView(crew),
            visitCapacity: crewVisitCapacity(crew.crewId, planning.crewCapacity),
          }))
        : planning.items.map((visit) =>
            visitView(visit, communityLabels, crews),
          );
    const applicableCommitments = commitmentsAvailable
      ? commitmentsForDate(vendor?.commitments, planning.date, query.communityId)
      : null;
    const capacity = {
      acceptedCommitmentCapacity: applicableCommitments
        ? commitmentQuantityForDate(applicableCommitments, planning.date)
        : null,
      commitments: applicableCommitments,
      configuredCapacity,
      effectiveOperationalCapacity,
    };
    const staffAvailabilitySection = query.tab !== 'availability'
      ? undefined
      : staffDay
        ? { available: true }
        : { available: false, reason: 'DEPENDENCY_UNAVAILABLE' as const };
    const appliedFilters: ManagerPlanningQuery = { ...query, date: planning.date };
    return {
      schemaVersion: '1.0',
      asOf: this.now().toISOString(),
      timezone: planning.timezone,
      ...(planning.timezoneSource
        ? { timezoneSource: planning.timezoneSource }
        : {}),
      appliedFilters,
      freshness: {
        booking: planning.sourceAsOf,
        ...(vendor?.sourceAsOf ? { vendor: vendor.sourceAsOf } : {}),
      },
      sections: {
        planning: { available: true, sourceAsOf: planning.sourceAsOf },
        crews: vendor?.crews
          ? { available: true, sourceAsOf: vendor.sourceAsOf }
          : { available: false, reason: 'DEPENDENCY_UNAVAILABLE' },
        capacity:
          effectiveOperationalCapacity.status === 'AVAILABLE'
            ? { available: true, sourceAsOf: planning.sourceAsOf }
            : { available: false, reason: effectiveOperationalCapacity.reason },
        ...(staffAvailabilitySection ? { staffAvailability: staffAvailabilitySection } : {}),
        capacityCommitments: commitmentsAvailable
          ? { available: true, sourceAsOf: vendor!.sourceAsOf }
          : { available: false, reason: 'DEPENDENCY_UNAVAILABLE' },
        communityLabels:
          labels || communityIds.length === 0
            ? {
                available: true,
                ...(labels?.sourceAsOf
                  ? { sourceAsOf: labels.sourceAsOf }
                  : {}),
              }
            : { available: false, reason: 'DEPENDENCY_UNAVAILABLE' },
      },
      data: {
        counts: planning.counts,
        tab: query.tab,
        items,
        capacity,
        ...(query.tab === 'availability'
          ? {
              staffAvailability: staffDay
                ? { date: staffDay.date, rosterAvailable: staffAvailability!.rosterAvailable, summary: staffDay.summary }
                : null,
            }
          : {}),
      },
      pagination: {
        nextCursor: planning.nextCursor,
        hasMore: planning.hasMore,
        total: null,
        totalAvailability: 'unavailable',
      },
    };
  }

  private async readiness(actor: PartnerActor, query: ManagerPlanningQuery): Promise<VendorCapacityReadiness | undefined> {
    if (!this.availability) return undefined;
    return this.availability.getVendorCapacityReadiness({
      vendorId: actor.vendorId,
      fromDate: query.date,
      toDate: query.date,
      ...(query.communityId ? { communityId: query.communityId } : {}),
    });
  }

  private async staffAvailability(actor: PartnerActor, query: ManagerPlanningQuery): Promise<VendorStaffAvailability | undefined> {
    if (!this.availability) return undefined;
    return this.availability.getVendorStaffAvailability({
      vendorId: actor.vendorId,
      fromDate: query.date,
      toDate: query.date,
    });
  }
}

/** Visits a crew can still take under the vendor's commitments. A crew with no commitment has zero, not unknown. */
function crewVisitCapacity(crewId: string, capacities: ManagerPlanningPage['crewCapacity']) {
  if (!capacities) return { status: 'UNAVAILABLE' as const, reason: 'DEPENDENCY_UNAVAILABLE' as const };
  const row = capacities.find((entry) => entry.crewId === crewId);
  return {
    status: 'AVAILABLE' as const,
    unit: 'visits' as const,
    committed: row?.committedVisits ?? 0,
    assigned: row?.assignedVisits ?? 0,
    available: row?.availableVisits ?? 0,
  };
}

type StaffDay = VendorStaffAvailability['days'][number];

function membersWithDay(crew: SchedulingCrew, day: StaffDay | undefined) {
  const byStaff = new Map((day?.staff ?? []).map((entry) => [entry.staffId, entry]));
  return members(crew).map((member) => {
    const entry = byStaff.get(member.staffId);
    return {
      ...member,
      dayAvailability: entry
        ? { status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}) }
        : { status: 'UNKNOWN' as const },
    };
  });
}

/**
 * Staff declarations, not attendance: a crew is confirmed only when every active
 * member declared available. Unknown never counts as available.
 */
function crewDayConfirmation(crew: SchedulingCrew, day: StaffDay | undefined, date: string) {
  if (!day) return { status: 'UNAVAILABLE' as const, reason: 'DEPENDENCY_UNAVAILABLE' as const };
  const byStaff = new Map(day.staff.map((entry) => [entry.staffId, entry.status]));
  const active = crew.staff.filter((member) => member.status === 'ACTIVE');
  const count = (status: string) => active.filter((member) => byStaff.get(member.staffId) === status).length;
  const available = count('available');
  const unavailable = count('unavailable');
  const notConfirmed = active.length - available - unavailable;
  return {
    status: 'AVAILABLE' as const,
    date,
    activeMemberCount: active.length,
    available,
    unavailable,
    notConfirmed,
    confirmed: active.length > 0 && available === active.length,
  };
}

export function parseManagerPlanningQuery(
  raw: Record<string, string | undefined>,
  now: Date,
): ManagerPlanningQuery {
  const date = raw.date?.trim()
    ? requireManagerDate(raw.date, 'date', now)
    : todayInOperationsTimeZone(now);
  const tab = raw.tab?.trim() || 'unassigned';
  if (tab !== 'unassigned' && tab !== 'assigned' && tab !== 'availability') {
    throw new ValidationError(
      'tab must be unassigned, assigned, or availability',
    );
  }
  const pageSize =
    raw.pageSize === undefined || raw.pageSize === ''
      ? 20
      : Number(raw.pageSize);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50)
    throw new ValidationError('pageSize must be an integer from 1 to 50');
  return {
    date,
    ...(optionalId(raw.visitWindowId, 'visitWindowId')
      ? { visitWindowId: optionalId(raw.visitWindowId, 'visitWindowId') }
      : {}),
    ...(optionalId(raw.communityId, 'communityId')
      ? { communityId: optionalId(raw.communityId, 'communityId') }
      : {}),
    tab,
    pageSize,
    ...(raw.cursor?.trim() ? { cursor: boundedCursor(raw.cursor) } : {}),
  };
}

function optionalId(
  value: string | undefined,
  field: string,
): string | undefined {
  if (value === undefined || value === '') return undefined;
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id))
    throw new ValidationError(`${field} is invalid`);
  return id;
}

function boundedCursor(value: string): string {
  const cursor = value.trim();
  if (cursor.length > 4096) throw new ValidationError('cursor is too long');
  return cursor;
}
