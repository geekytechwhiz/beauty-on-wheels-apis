import {
  WORKFORCE_BASED_CAPACITY,
  resolveWorkforceLanes,
  weekdayOfCivilDate,
  type CommitmentWorkforce,
} from '@api-hub/event-platform';
import { ValidationError } from '@api-hub/utils';

import type { DayOfWeek } from '../types/api-types';
import type { CrewDdbItem, StaffDdbItem } from '../types/repository.types';
import type { CrewCapacityTerms, TimeInterval } from './crew-capacity';

/**
 * WORKFORCE-BASED CAPACITY
 * ------------------------
 * A team (the Crew entity) supplies the time of each member separately. A member's
 * productive minutes are the service window cut by the member's own hours and breaks;
 * the planned utilisation keeps part of them free for travel and delays. Visits are never
 * split between members, so the number of visits a team can execute is
 * Σ over members floor(sellable minutes of the member / visit duration).
 *
 * Membership is effective-dated on the team; schedules and skills belong to the staff
 * record; dated leave belongs to Availability Service. Availability owns the sellable
 * balance; the figures here support decisions and are never a sales balance.
 */

export const CAPACITY_MODE = { WORKFORCE_BASED: WORKFORCE_BASED_CAPACITY } as const;
export type CapacityMode = (typeof CAPACITY_MODE)[keyof typeof CAPACITY_MODE];

export interface WorkforceSettings {
  /** Minimum free time between work in two different communities. */
  travelBufferMinutes: number;
  /** Share of productive time planned for visits. */
  utilizationPercent: number;
  maxDailyMinutes: number;
  maxWeeklyMinutes: number;
}

export const DEFAULT_WORKFORCE_SETTINGS: WorkforceSettings = {
  travelBufferMinutes: 30,
  utilizationPercent: 80,
  maxDailyMinutes: 9 * 60,
  maxWeeklyMinutes: 48 * 60,
};

export interface TeamMember {
  staffId: string;
  effectiveFrom: string;
  /** Last day on the team; null = until further notice. */
  effectiveTo: string | null;
}

export interface StaffWorkSchedule {
  workingDays: DayOfWeek[];
  workingIntervals: TimeInterval[];
  breakIntervals: TimeInterval[];
  /** Stricter personal limits; vendor settings apply otherwise. */
  maxDailyMinutes?: number;
  maxWeeklyMinutes?: number;
}

/** What one visit asks of a team. Comes from Service Catalog. */
export interface VisitWorkload {
  visitDurationMinutes: number;
  requiredWorkers: number;
}

export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function isMemberOn(member: TeamMember, date: string): boolean {
  return date >= member.effectiveFrom && (member.effectiveTo === null || date <= member.effectiveTo);
}

/** Membership periods of a team. Teams saved before effective dating belong since their creation. */
export function teamMembers(crew: Pick<CrewDdbItem, 'members' | 'staffIds' | 'createdAt'>): TeamMember[] {
  return (
    crew.members ??
    (crew.staffIds ?? []).map((staffId) => ({ staffId, effectiveFrom: crew.createdAt?.slice(0, 10) ?? '1970-01-01', effectiveTo: null }))
  );
}

/** Staff on the team on `date`, in the order they joined. `staffIds` keeps this projection for existing readers. */
export function staffIdsOn(members: readonly TeamMember[], date: string): string[] {
  return [...new Set(members.filter((member) => isMemberOn(member, date)).map((member) => member.staffId))];
}

/** Crew row with `staffIds` recomputed for `today`, so a membership that starts or ends needs no job. */
export function withCurrentStaff<T extends CrewDdbItem>(crew: T, today: string): T {
  return crew.members ? { ...crew, staffIds: staffIdsOn(crew.members, today) } : crew;
}

/**
 * Membership after the roster is replaced with `staffIds` from `today` on. People who leave
 * worked until yesterday; people who stay keep their period, including a planned end.
 */
export function replaceRoster(members: readonly TeamMember[], staffIds: readonly string[], today: string): TeamMember[] {
  const yesterday = shiftDate(today, -1);
  const next: TeamMember[] = [];
  const current = new Set<string>();
  for (const member of members) {
    if (isMemberOn(member, today) && !staffIds.includes(member.staffId)) {
      if (member.effectiveFrom <= yesterday) next.push({ ...member, effectiveTo: yesterday });
      continue;
    }
    if (member.effectiveFrom > today && !staffIds.includes(member.staffId)) continue;
    if (isMemberOn(member, today)) current.add(member.staffId);
    next.push(member);
  }
  for (const staffId of staffIds) {
    if (current.has(staffId)) continue;
    const planned = next.findIndex((member) => member.staffId === staffId && member.effectiveFrom > today);
    if (planned >= 0) next[planned] = { ...next[planned], effectiveFrom: today };
    else next.push({ staffId, effectiveFrom: today, effectiveTo: null });
  }
  return next;
}

function invalid(code: string, field: string, message: string): ValidationError {
  return new ValidationError(message, [{ code, field, message }]);
}

/** Periods of one person on one team may not overlap. */
export function assertMembershipPeriods(members: readonly TeamMember[]): void {
  const byStaff = new Map<string, TeamMember[]>();
  for (const member of members) {
    if (member.effectiveTo !== null && member.effectiveTo < member.effectiveFrom) {
      throw invalid('INVALID_MEMBERSHIP_PERIOD', 'effectiveTo', 'effectiveTo must not be before effectiveFrom');
    }
    byStaff.set(member.staffId, [...(byStaff.get(member.staffId) ?? []), member]);
  }
  for (const [staffId, periods] of byStaff) {
    const sorted = [...periods].sort((left, right) => (left.effectiveFrom < right.effectiveFrom ? -1 : 1));
    for (let index = 1; index < sorted.length; index += 1) {
      const previous = sorted[index - 1];
      if (previous.effectiveTo === null || previous.effectiveTo >= sorted[index].effectiveFrom) {
        throw invalid('MEMBERSHIP_PERIOD_OVERLAP', 'effectiveFrom', `Staff member ${staffId} is already on this team in that period`);
      }
    }
  }
}

/**
 * Members as published to Availability: active staff only, periods already over are left
 * out. A person with a schedule outside the window contributes nothing there.
 */
export function commitmentMembers(
  members: readonly TeamMember[],
  staff: ReadonlyMap<string, Pick<StaffDdbItem, 'status' | 'workSchedule' | 'offeringIds'>>,
  today: string,
): CommitmentWorkforce['members'] {
  return members
    .filter((member) => member.effectiveTo === null || member.effectiveTo >= today)
    .filter((member) => staff.get(member.staffId)?.status === 'ACTIVE')
    .map((member) => {
      const { workSchedule, offeringIds } = staff.get(member.staffId)!;
      return {
        memberId: member.staffId,
        effectiveFrom: member.effectiveFrom,
        effectiveTo: member.effectiveTo,
        ...(workSchedule
          ? {
            workingDays: workSchedule.workingDays,
            workingIntervals: workSchedule.workingIntervals,
            breakIntervals: workSchedule.breakIntervals,
          }
          : {}),
        ...(offeringIds ? { offeringIds } : {}),
      };
    })
    .sort((left, right) =>
      left.memberId === right.memberId
        ? left.effectiveFrom < right.effectiveFrom ? -1 : 1
        : left.memberId < right.memberId ? -1 : 1);
}

export interface TeamDayCapacity {
  date: string;
  availableMembers: number;
  productiveMinutes: number;
  /** Productive minutes x utilisation, summed over members. */
  plannedMinutes: number;
  /** plannedMinutes / minutes per visit, ignoring that visits cannot be split. */
  theoreticalVisits: number | null;
  /** Visits the members can actually carry out. */
  executableVisits: number | null;
}

export type WorkforceTerms = CrewCapacityTerms & { workforce: CommitmentWorkforce };

/** Capacity of a team in a service window on one date, before leave declared in Availability. */
export function teamDayCapacity(
  terms: WorkforceTerms,
  date: string,
  workload: VisitWorkload | undefined,
): TeamDayCapacity {
  const lanes = resolveWorkforceLanes(terms, date);
  const minutes = lanes.map((lane) => lane.segments.reduce((sum, segment) => sum + segment.end - segment.start, 0));
  const planned = minutes.map((value) => Math.floor((value * (100 - terms.operationalBufferPercent)) / 100));
  const pooled = planned.reduce((sum, value) => sum + value, 0);
  const duration = workload?.visitDurationMinutes;
  const workers = workload?.requiredWorkers ?? 1;
  // Members work together in fixed groups, the same grouping Availability allocates with.
  let executable = 0;
  if (duration) {
    for (let index = 0; index + workers <= planned.length; index += workers) {
      executable += Math.floor(Math.min(...planned.slice(index, index + workers)) / duration);
    }
  }
  return {
    date,
    availableMembers: lanes.length,
    productiveMinutes: minutes.reduce((sum, value) => sum + value, 0),
    plannedMinutes: pooled,
    theoreticalVisits: duration ? Math.floor(pooled / (duration * workers)) : null,
    executableVisits: duration ? executable : null,
  };
}

export function weekdayOf(date: string): DayOfWeek {
  return weekdayOfCivilDate(date) as DayOfWeek;
}
