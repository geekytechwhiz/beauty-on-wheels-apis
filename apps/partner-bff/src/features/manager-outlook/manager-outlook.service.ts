import { ValidationError } from '@api-hub/utils';

import type { AvailabilityInternalClient, VendorCapacityOverview } from '../../clients/availability-internal.client';
import type { ManagerOutlook, PartnerActor, PartnerInternalClient } from '../../clients/partner-internal.client';
import { requireManagerDate } from '../../shared/time';
import { crewMap, labelMap, type SectionAvailability } from '../manager-shared';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export interface ManagerOutlookQuery {
  date?: string;
  upcomingDays?: number;
  communityId?: string;
}

/**
 * The crew planning horizon in one read: Booking's workload beside Availability's working minutes,
 * and the plans that need someone's attention.
 */
export class ManagerOutlookService {
  constructor(
    private readonly client: PartnerInternalClient,
    private readonly availability: Pick<AvailabilityInternalClient, 'getVendorCapacityOverview'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async get(actor: PartnerActor, query: ManagerOutlookQuery) {
    // Booking authorizes the manager; nothing else is read before it agrees.
    const outlook = await this.client.readBooking(actor, 'outlook', query) as ManagerOutlook;
    const communityIds = [...new Set(outlook.days.flatMap((day) => day.groups.flatMap((group) => group.communityId ?? [])))];
    const [capacityResult, vendorResult] = await Promise.allSettled([
      this.availability.getVendorCapacityOverview({
        vendorId: actor.vendorId,
        fromDate: outlook.fromDate,
        toDate: outlook.toDate,
        ...(query.communityId ? { communityId: query.communityId } : {}),
      }),
      this.client.readVendor(actor, { includeCrews: true, ...(communityIds.length ? { communityIds } : {}) }),
    ]);
    const capacity = capacityResult.status === 'fulfilled' ? capacityResult.value : undefined;
    const vendor = vendorResult.status === 'fulfilled' ? vendorResult.value : undefined;
    const crews = crewMap(vendor?.crews);
    const communities = labelMap(vendor?.communities);
    const minutes = new Map((capacity?.dates ?? []).map((date) => [date.date, date]));
    return {
      schemaVersion: '1.0' as const,
      asOf: this.now().toISOString(),
      timezone: outlook.timezone,
      fromDate: outlook.fromDate,
      toDate: outlook.toDate,
      sections: {
        workload: { available: true, sourceAsOf: outlook.sourceAsOf },
        capacity: section(Boolean(capacity)),
        crews: section(Boolean(vendor?.crews)),
      },
      days: outlook.days.map(({ groups, ...day }) => ({
        ...day,
        capacity: dayCapacity(minutes.get(day.date)),
        groups: groups.map((group) => ({
          ...group,
          ...(group.communityId && communities.get(group.communityId) ? { communityName: communities.get(group.communityId) } : {}),
          ...(group.crewId && crews.get(group.crewId)?.name ? { crewName: crews.get(group.crewId)!.name } : {}),
        })),
      })),
      shortages: capacity ? capacity.issues : null,
      exceptions: outlook.exceptions,
      exceptionsTruncated: outlook.exceptionsTruncated,
    };
  }
}

function section(available: boolean): SectionAvailability {
  return available ? { available } : { available, reason: 'DEPENDENCY_UNAVAILABLE' };
}

/** Null when Availability could not answer or has no plan for the day, never a made-up zero. */
function dayCapacity(day: VendorCapacityOverview['dates'][number] | undefined) {
  if (!day) return null;
  return {
    sellableMinutes: day.sellableMinutes,
    committedMinutes: day.soldMinutes + day.renewalReservedMinutes,
    availableMinutes: day.availableMinutes,
    deficitMinutes: day.deficitMinutes,
  };
}

export function parseManagerOutlookQuery(raw: Record<string, string | undefined>, now: Date): ManagerOutlookQuery {
  const days = raw.days?.trim() ? Number(raw.days) : undefined;
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 31)) throw new ValidationError('days must be a positive integer within the planning horizon');
  const communityId = raw.communityId?.trim();
  if (communityId && !ID.test(communityId)) throw new ValidationError('communityId is invalid');
  return {
    ...(raw.date?.trim() ? { date: requireManagerDate(raw.date, 'date', now) } : {}),
    ...(days !== undefined ? { upcomingDays: days } : {}),
    ...(communityId ? { communityId } : {}),
  };
}
