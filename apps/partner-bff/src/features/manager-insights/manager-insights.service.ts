import { createLogger } from '@api-hub/observability';

import type {
  AvailabilityInternalClient,
  VendorCapacityOverview,
  VendorStaffAvailability,
} from '../../clients/availability-internal.client';
import type {
  CapacityProposalSource,
  ManagerOverview,
  PartnerActor,
  PartnerInternalClient,
  SchedulingCrew,
} from '../../clients/partner-internal.client';
import { addDays, todayInTimeZone } from '../../shared/time';
import { crewMap, labelMap, type SectionAvailability } from '../manager-shared';
import { countBySeverity, rankedIssues } from './manager-issues';

/** Same horizon as crew planning. */
const HORIZON_DAYS = 14;
const MAX_ISSUES = 20;
const MAX_PROPOSALS = 10;

type AvailabilityReads = Pick<AvailabilityInternalClient, 'getVendorCapacityOverview' | 'getVendorStaffAvailability'>;

/**
 * What the manager Home needs beyond today's numbers: ranked problems (L16), dates that are
 * short of capacity (L17) and new work on offer (L18). Read only: it never changes a
 * commitment, a visit or a proposal. A source that fails makes its section null, never zero.
 */
export class ManagerInsightsService {
  private readonly logger = createLogger({ name: 'ManagerInsightsService' });

  constructor(
    private readonly client: PartnerInternalClient,
    private readonly availability: AvailabilityReads,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async get(actor: PartnerActor) {
    // Booking authorizes the manager; nothing else is read before it agrees.
    const overview = await this.client.readBooking(actor, 'overview', {}) as ManagerOverview;
    const now = this.now();
    const today = overview.days[0]?.date ?? todayInTimeZone(now, overview.timezone);
    const range = { vendorId: actor.vendorId, fromDate: today, toDate: addDays(today, HORIZON_DAYS - 1) };
    const [capacity, staff, crewData, proposalData] = await Promise.all([
      this.optional(actor, 'capacity', this.availability.getVendorCapacityOverview(range)),
      this.optional(actor, 'staffAvailability', this.availability.getVendorStaffAvailability(range)),
      this.optional(actor, 'crews', this.client.readVendor(actor, { includeCrews: true })),
      this.optional(actor, 'proposals', this.client.readVendor(actor, { includeProposals: true, proposalStatuses: ['SENT', 'COUNTERED'] })),
    ]);
    const proposals = proposalData?.unavailableSections?.includes('proposals') ? undefined : proposalData?.proposals;

    const communityIds = [...new Set([
      ...overview.days.flatMap((day) => day.visits.flatMap((visit) => visit.communityId ?? [])),
      ...overview.issues.flatMap((issue) => issue.communityId ?? []),
      ...(capacity?.pools ?? []).map((pool) => pool.communityId),
      ...(proposals ?? []).map((proposal) => proposal.communityId),
    ])];
    const labels = communityIds.length
      ? await this.optional(actor, 'communityLabels', this.client.readVendor(actor, { communityIds }))
      : undefined;
    const communities = labelMap(labels?.communities);
    const crews = crewMap(crewData?.crews);

    const issues = rankedIssues({ overview, today, now, communities, crews, capacity, staff });
    const bySeverity = countBySeverity(issues);
    return {
      schemaVersion: '1.0' as const,
      asOf: now.toISOString(),
      timezone: overview.timezone,
      fromDate: range.fromDate,
      toDate: range.toDate,
      sections: {
        // Reported problems are missing from the ranking when Booking could not read them.
        issues: section(overview.issuesAvailable),
        capacity: section(Boolean(capacity)),
        staffAvailability: section(Boolean(staff?.rosterAvailable)),
        crews: section(Boolean(crewData?.crews)),
        proposals: section(Boolean(proposals)),
      },
      issues: {
        total: issues.length,
        bySeverity,
        items: issues.slice(0, MAX_ISSUES),
        /** Visits are checked up to this day; capacity up to toDate. */
        visitsCheckedThrough: overview.days[overview.days.length - 1]?.date ?? today,
      },
      capacityShortage: capacity ? shortageView(capacity, staff, communities, crews) : null,
      growth: proposals
        ? {
            ...growthView(proposals, capacity, crewData?.crews, communities, now),
            /** True while something critical or high is open: show it before any new work. */
            showAfterIssues: bySeverity.critical + bySeverity.high > 0,
          }
        : null,
    };
  }

  private async optional<T>(actor: PartnerActor, source: string, read: Promise<T>): Promise<T | undefined> {
    try {
      return await read;
    } catch {
      this.logger.warn({
        event: 'manager_insights_source_unavailable',
        source,
        vendorId: actor.vendorId,
        correlationId: actor.correlationId,
      });
      return undefined;
    }
  }
}

function section(available: boolean): SectionAvailability {
  return available ? { available } : { available, reason: 'DEPENDENCY_UNAVAILABLE' };
}

/** Dates and communities where promised time is more than working time. Existing commitments are only listed. */
function shortageView(
  capacity: VendorCapacityOverview,
  staff: VendorStaffAvailability | undefined,
  communities: ReadonlyMap<string, string>,
  crews: ReadonlyMap<string, SchedulingCrew>,
) {
  const dates = capacity.dates.filter((day) => day.deficitMinutes > 0);
  const pools = capacity.pools.filter((pool) => pool.totals.deficitMinutes > 0 || pool.openShortages > 0);
  return {
    hasShortage: dates.length > 0 || pools.length > 0,
    unit: 'minutes' as const,
    deficitMinutes: dates.reduce((total, day) => total + day.deficitMinutes, 0),
    dates: dates.map((day) => ({
      date: day.date,
      requiredMinutes: day.soldMinutes + day.renewalReservedMinutes + day.heldMinutes,
      workingMinutes: day.sellableMinutes,
      deficitMinutes: day.deficitMinutes,
      unavailableStaff: staff?.rosterAvailable
        ? staff.days.find((entry) => entry.date === day.date)?.summary.unavailable ?? null
        : null,
    })),
    communities: pools.map((pool) => ({
      communityId: pool.communityId,
      ...(communities.get(pool.communityId) ? { displayName: communities.get(pool.communityId) } : {}),
      deficitMinutes: pool.totals.deficitMinutes,
      openShortages: pool.openShortages,
      crews: pool.teamIds.map((crewId) => ({
        crewId,
        ...(crews.get(crewId)?.name ? { displayName: crews.get(crewId)!.name } : {}),
      })),
      commitments: pool.commitments.map(({ commitmentId, status, effectiveFrom, effectiveTo, maxVisitsPerDay }) =>
        ({ commitmentId, status, effectiveFrom, effectiveTo, maxVisitsPerDay })),
    })),
  };
}

/** Open proposals beside current use. Whether a team can deliver one is answered by the proposal's feasibility route. */
function growthView(
  proposals: readonly CapacityProposalSource[],
  capacity: VendorCapacityOverview | undefined,
  crews: readonly SchedulingCrew[] | undefined,
  communities: ReadonlyMap<string, string>,
  now: Date,
) {
  const open = proposals
    .filter((proposal) => Date.parse(proposal.responseDeadline) > now.getTime())
    .sort((left, right) => Date.parse(left.responseDeadline) - Date.parse(right.responseDeadline));
  const members = new Set((crews ?? []).flatMap((crew) => crew.staff.filter((item) => item.status === 'ACTIVE').map((item) => item.staffId)));
  return {
    openProposals: open.length,
    awaitingYourReply: open.filter((proposal) => proposal.status === 'SENT').length,
    proposals: open.slice(0, MAX_PROPOSALS).map((proposal) => ({
      proposalId: proposal.proposalId,
      status: proposal.status,
      community: {
        communityId: proposal.communityId,
        ...(communities.get(proposal.communityId) ? { displayName: communities.get(proposal.communityId) } : {}),
      },
      quantity: proposal.quantity,
      responseDeadline: proposal.responseDeadline,
      /** Working minutes the platform asks for on the busiest weekday; null for proposals without crew terms. */
      requiredMinutesPerDay: proposal.capacitySummary?.peakDailyProductiveCrewMinutes ?? null,
      proposedPayoutRate: proposal.proposedPayoutRate ?? null,
      payoutBasis: 'perVisit' as const,
    })),
    /** Pay per visit depends on the car's category and a proposal carries one rate, so no total is worked out from it. */
    earningEstimate: null,
    utilization: capacity
      ? {
          percent: capacity.totals.utilizationPercent,
          workingMinutes: capacity.totals.sellableMinutes,
          availableMinutes: capacity.totals.availableMinutes,
        }
      : null,
    workforce: crews
      ? {
          availableCrews: crews.filter((crew) => crew.availabilityStatus === 'AVAILABLE').length,
          unavailableCrews: crews.filter((crew) => crew.availabilityStatus !== 'AVAILABLE').length,
          activeCrewMembers: members.size,
        }
      : null,
  };
}
