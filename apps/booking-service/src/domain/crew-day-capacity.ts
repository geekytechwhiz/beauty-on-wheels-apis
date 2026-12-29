import {
  clockMinutes,
  intersectSegments,
  productiveSegments,
  resolveCrewDaySchedules,
  type MinuteInterval,
  type VendorCommitmentSupply,
} from '@api-hub/event-platform';

import {
  PACKAGE_VISIT_STATUS,
  VISIT_ASSIGNMENT_STATUS,
  type PackageVisitRecord,
} from '../types/package-visit.types';
import { SchedulingCrew, assertCrewAssignable } from './crew-assignment';
import { visitIndexDate } from './package-visit';

/**
 * Per-crew daily visit capacity, read from the capacity the vendor committed.
 *
 * A commitment names its community, crews, working hours and visits per day. That is both the
 * number a manager sees for a crew and the limit up to which new visits go to that crew by
 * default, so the two can never disagree. One visit counts as one car.
 */

/** Actor recorded on assignments made from a vendor's commitment, without a manager. */
export const DEFAULT_CREW_ACTOR = 'capacityCommitment';

const HOLDING_STATUSES: ReadonlySet<string> = new Set(['ACTIVE', 'CHANGE_PENDING', 'REDUCED']);
const DAY_MINUTES = 24 * 60;

/** One crew's part of one commitment on one date. */
export interface CrewDaySlot {
  crewId: string;
  commitmentId: string;
  communityId: string;
  offeringIds: string[];
  /** Working time after breaks, in minutes from midnight. */
  segments: MinuteInterval[];
  visits: number;
}

export interface CrewDayCapacity {
  crewId: string;
  committedVisits: number;
  assignedVisits: number;
  /** Never negative; assignedVisits above committedVisits shows how far a crew is over. */
  availableVisits: number;
}

/** Crews that work the date under a held commitment. Several crews on one commitment share its visits evenly. */
export function crewDaySlots(supplies: readonly VendorCommitmentSupply[], date: string): CrewDaySlot[] {
  return supplies
    .filter((supply) => HOLDING_STATUSES.has(supply.status) && supply.effectiveFrom <= date && date <= supply.effectiveTo)
    .flatMap((supply) => {
      const working = resolveCrewDaySchedules(supply, [...new Set(supply.crewIds)], date)
        .map((schedule) => ({ crewId: schedule.crewId, segments: productiveSegments(schedule) }))
        .filter((crew) => crew.segments.length > 0);
      const visits = supply.workforce?.maxVisitsPerDay ?? supply.legacy.quantity;
      const share = Math.floor(visits / Math.max(1, working.length));
      const extra = visits - share * working.length;
      return working.map((crew, index) => ({
        ...crew,
        commitmentId: supply.commitmentId,
        communityId: supply.communityId,
        offeringIds: supply.supportedOfferingIds,
        visits: share + (index < extra ? 1 : 0),
      }));
    });
}

/** Visits that use up a crew's day: everything given to a crew that was not cancelled. */
function usesCrew(visit: PackageVisitRecord): boolean {
  return Boolean(visit.crewAssignment?.crewId) && visit.status !== PACKAGE_VISIT_STATUS.CANCELLED;
}

/** Every crew with committed or assigned visits on the date, optionally for one community. */
export function crewDayCapacities(input: {
  supplies: readonly VendorCommitmentSupply[];
  visits: readonly PackageVisitRecord[];
  date: string;
  communityId?: string;
}): CrewDayCapacity[] {
  const inScope = (communityId: string | undefined) => !input.communityId || communityId === input.communityId;
  const totals = new Map<string, { committed: number; assigned: number }>();
  const add = (crewId: string, committed: number, assigned: number) => {
    const current = totals.get(crewId) ?? { committed: 0, assigned: 0 };
    totals.set(crewId, { committed: current.committed + committed, assigned: current.assigned + assigned });
  };
  for (const slot of crewDaySlots(input.supplies, input.date)) {
    if (inScope(slot.communityId)) add(slot.crewId, slot.visits, 0);
  }
  for (const visit of input.visits) {
    if (usesCrew(visit) && inScope(visit.communityId)) add(visit.crewAssignment!.crewId, 0, 1);
  }
  return [...totals].map(([crewId, { committed, assigned }]) => ({
    crewId,
    committedVisits: committed,
    assignedVisits: assigned,
    availableVisits: Math.max(0, committed - assigned),
  }));
}

/** Clock range the visit is due in. Undefined when no time is stored: any working hours then fit. */
function visitInterval(visit: PackageVisitRecord): MinuteInterval | undefined {
  const window = visit.visitWindowSnapshot;
  const [startTime, endTime] = visit.schedule?.startTime
    ? [visit.schedule.startTime, visit.schedule.endTime]
    : [window?.startTime, window?.endTime];
  if (!startTime || (!visit.schedule && window?.allDay)) return undefined;
  const start = clockMinutes(startTime);
  const end = endTime ? clockMinutes(endTime) : start + Math.max(1, visit.durationMinutes);
  // An end before the start is an overnight window; its first evening decides the crew.
  return { start, end: end > start ? end : DAY_MINUTES };
}

function serves(slot: CrewDaySlot, visit: PackageVisitRecord): boolean {
  if (slot.communityId !== visit.communityId) return false;
  const interval = visitInterval(visit);
  return !interval || intersectSegments(slot.segments, [interval]).length > 0;
}

/**
 * Gives each visit without a crew to the crew committed to its community and window, while that
 * crew still has committed visits left on the day. Anything above the commitment stays
 * unassigned for the manager.
 *
 * Every booking of the community counts, whatever its package. The crews of the commitment the
 * plan was sold against (`soldCommitmentId`) are tried first, then crews committed to the same
 * package, then the community's other crews.
 */
export function assignDefaultCrews(input: {
  visits: readonly PackageVisitRecord[];
  supplies: readonly VendorCommitmentSupply[];
  crews: readonly SchedulingCrew[];
  /** The vendor's stored visits per service date. */
  booked: ReadonlyMap<string, readonly PackageVisitRecord[]>;
  offeringId: string;
  soldCommitmentId?: string;
  now: string;
}): PackageVisitRecord[] {
  const staffByCrew = assignableStaff(input.crews);
  const fit = (slot: CrewDaySlot) =>
    slot.commitmentId === input.soldCommitmentId ? 2 : slot.offeringIds.includes(input.offeringId) ? 1 : 0;
  const incoming = new Set(input.visits.map(occurrenceKey));
  const days = new Map<string, { slots: CrewDaySlot[]; taken: PackageVisitRecord[] }>();
  const dayFor = (date: string) => {
    let day = days.get(date);
    if (!day) {
      day = {
        slots: crewDaySlots(input.supplies, date).filter((slot) => staffByCrew.has(slot.crewId)),
        // A retried or rescheduled visit may already be stored; it must not count against itself.
        taken: (input.booked.get(date) ?? []).filter((visit) => usesCrew(visit) && !incoming.has(occurrenceKey(visit))),
      };
      days.set(date, day);
    }
    return day;
  };

  return input.visits.map((visit) => {
    const date = visitIndexDate(visit);
    if (!date || visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED || visit.crewAssignment?.crewId) return visit;
    const day = dayFor(date);
    const serving = day.slots.filter((slot) => serves(slot, visit));
    const room = (crewId: string) => {
      const own = serving.filter((slot) => slot.crewId === crewId);
      const used = day.taken.filter((taken) => taken.crewAssignment?.crewId === crewId && own.some((slot) => serves(slot, taken)));
      return own.reduce((total, slot) => total + slot.visits, 0) - used.length;
    };
    const [best] = serving
      .map((slot) => ({ crewId: slot.crewId, commitmentId: slot.commitmentId, fit: fit(slot), room: room(slot.crewId) }))
      .filter((option) => option.room > 0)
      .sort((left, right) => right.fit - left.fit
        || left.commitmentId.localeCompare(right.commitmentId)
        || right.room - left.room
        || left.crewId.localeCompare(right.crewId));
    if (!best) return visit;
    const next: PackageVisitRecord = {
      ...visit,
      assignmentStatus: VISIT_ASSIGNMENT_STATUS.ASSIGNED,
      crewAssignment: {
        crewId: best.crewId,
        assignedAt: input.now,
        assignedBy: DEFAULT_CREW_ACTOR,
        assignedStaffIds: staffByCrew.get(best.crewId) ?? [],
      },
    };
    day.taken.push(next);
    return next;
  });
}

/** Active staff per crew that can take work. Inactive or empty crews are left out. */
function assignableStaff(crews: readonly SchedulingCrew[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const crew of crews) {
    try {
      result.set(crew.crewId, assertCrewAssignable(crew));
    } catch {
      // Not assignable: its visits wait for the manager.
    }
  }
  return result;
}

function occurrenceKey(visit: Pick<PackageVisitRecord, 'planId' | 'ordinal'>): string {
  return `${visit.planId}#${visit.ordinal}`;
}
