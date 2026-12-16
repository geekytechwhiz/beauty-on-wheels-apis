import { ValidationError } from '@api-hub/utils';

import { SchedulingCrew } from './crew-assignment';
import { resolveAssignmentStatus, visitHasDatedCommitment } from './package-visit';
import { describeWindowClock } from './visit-window';
import {
  OPERATIONS_TIMEZONE,
  SUMMARY_VISIT_CAP,
  calendarDateInTimeZone,
  eachDate,
  inclusiveDayCount,
} from './vendor-package-visits';
import {
  PACKAGE_VISIT_STATUS,
  PackageVisitRecord,
  PackageVisitStatus,
  VisitAssignmentStatus,
  VisitValidationStatus,
} from '../types/package-visit.types';

export const STAFF_WORK_DAY_CAP = 14;
export const STAFF_WORK_VISIT_CAP = SUMMARY_VISIT_CAP;
export const STAFF_WORK_REASON = {
  NO_CREW: 'noCrewAssignment',
} as const;
export const STAFF_WORK_ORDERING = 'arrivalWindowThenParkingBay' as const;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ACTIVE = 'ACTIVE';
const STAFF_WORK_LIMIT_MAX = 50;

export interface StaffWorkQuery {
  fromDate: string;
  toDate: string;
  status?: PackageVisitStatus;
  limit: number;
  offset: number;
}

export interface StaffCrewMemberView {
  staffId: string;
  name?: string;
}

/** Crew identity only. Staff home does not return the crew roster. */
export interface StaffCrewView {
  crewId: string;
  name: string;
  vanLabel: string;
}

/** Public directory label. No association contact or address is read. */
export interface CommunityLabel {
  communityId: string;
  name: string;
  locality?: string;
  city?: string;
}

export interface StaffCommunityProgress extends CommunityLabel {
  assignedCount: number;
  completedCount: number;
}

export interface StaffVisitBlocker {
  reason: string;
}

export interface StaffArrivalWindow {
  startTime: string;
  endTime: string;
}

/**
 * Shift preview derived from today's assigned visits.
 * Check-in / OFF_SHIFT is not a booking domain concept — omit status.
 */
export interface StaffShiftSummary {
  assignedVisitCount: number;
  startTime?: string;
  endTime?: string;
  firstArrivalWindow?: StaffArrivalWindow;
}

export interface StaffAssignedVisit {
  visitId: string;
  planId: string;
  /** Day the visit is on this staff member's list. See staffWorkDate. */
  scheduledDate: string;
  /** Alias of scheduledDate when the query is a single civil day. */
  date?: string;
  scheduleStartDate?: string;
  scheduleEndDate?: string;
  status: PackageVisitStatus;
  statusAt?: string;
  assignmentStatus: VisitAssignmentStatus;
  community?: {
    communityId: string;
    name?: string;
    locality?: string;
    city?: string;
  };
  visitWindow?: {
    visitWindowId: string;
    displayName?: string;
    startTime?: string;
    endTime?: string;
    timezone?: string;
    allDay?: boolean;
    crossesMidnight?: boolean;
    windowTimeKnown: boolean;
  };
  crew: {
    crewId: string;
    name?: string;
    vanLabel?: string;
  };
  vehicle: {
    vehicleId?: string;
    registrationNumber?: string;
    displayName?: string;
    vehicleType?: string;
    parkingBay?: string;
  };
  service: {
    serviceId: string;
    name?: string;
    estimatedMinutes?: number;
  };
  blockers: StaffVisitBlocker[];
  /** Flat fields kept for existing clients. Prefer nested objects above. */
  crewId: string;
  communityId?: string;
  visitWindowId?: string;
  visitWindowName?: string;
  windowTimeKnown: boolean;
  allDay?: boolean;
  crossesMidnight?: boolean;
  windowStart?: string;
  windowEnd?: string;
  windowTimezone?: string;
  serviceId: string;
  serviceName?: string;
  estimatedMinutes?: number;
  parkingBay?: string;
  startedAt?: string;
  completedAt?: string;
  missedAt?: string;
  validationStatus?: VisitValidationStatus;
  blockReason?: string;
}

export interface StaffWorkMetrics {
  assigned: number;
  completed: number;
  inProgress: number;
  remaining: number;
  missed: number;
  cancelled: number;
  blocked: number;
  durationKnown: boolean;
  estimatedMinutes?: number;
}

export interface StaffAssignedWork {
  timezone: typeof OPERATIONS_TIMEZONE;
  /** Present when fromDate === toDate (including `date=` queries). */
  date?: string;
  fromDate: string;
  toDate: string;
  staffId: string;
  /** The signed-in staff member. Sent even when nothing is assigned. */
  staff: StaffCrewMemberView;
  /**
   * Visit-derived shift preview for check-in / active queue headers.
   * Not a persisted check-in record.
   */
  shift: StaffShiftSummary;
  /** Only crews with work in the range. Identity only — no roster. */
  crews: StaffCrewView[];
  /** Directory labels plus per-community progress for the filtered visit set. */
  communities: StaffCommunityProgress[];
  reason?: typeof STAFF_WORK_REASON.NO_CREW;
  /** Totals cover every matching visit in the range, including visits on later pages. */
  complete: true;
  /** Display order: arrival window start, then parking bay, then visitId. */
  ordering: typeof STAFF_WORK_ORDERING;
  metrics: StaffWorkMetrics;
  items: StaffAssignedVisit[];
  nextToken: string | null;
}

export function isActiveStatus(status: string | undefined): boolean {
  return status?.trim().toUpperCase() === ACTIVE;
}

export function eligibleCrews(crews: readonly SchedulingCrew[], vendorId: string, staffId: string): SchedulingCrew[] {
  return crews.filter((crew) => (
    crew.vendorId === vendorId
    && isActiveStatus(crew.status)
    && crew.staff.some((member) => member.staffId === staffId && isActiveStatus(member.status))
  ));
}

/** Name from the roster. The staff row can sit on an inactive crew, so every crew is read. */
export function staffMember(crews: readonly SchedulingCrew[], staffId: string): StaffCrewMemberView {
  const name = crews.flatMap((crew) => crew.staff)
    .find((member) => member.staffId === staffId && member.name?.trim())?.name?.trim();
  return { staffId, ...(name ? { name } : {}) };
}

export function toStaffCrew(crew: SchedulingCrew): StaffCrewView {
  return {
    crewId: crew.crewId,
    name: crew.name,
    vanLabel: crew.vanLabel,
  };
}

function requireDate(value: string | undefined, field: string): string {
  const date = value?.trim() ?? '';
  if (!DATE_PATTERN.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    throw new ValidationError(`${field} must be YYYY-MM-DD`);
  }
  return date;
}

export function parseStaffWorkQuery(
  query: Record<string, string | undefined> | null | undefined,
  now: Date,
): StaffWorkQuery {
  const source = query ?? {};
  const date = source.date?.trim();
  const from = source.fromDate?.trim();
  const to = source.toDate?.trim();
  if (date && (from || to)) {
    throw new ValidationError('date cannot be combined with fromDate or toDate');
  }
  let fromDate: string;
  let toDate: string;
  if (date) {
    fromDate = requireDate(date, 'date');
    toDate = fromDate;
  } else if (from || to) {
    fromDate = requireDate(from, 'fromDate');
    toDate = requireDate(to, 'toDate');
  } else {
    fromDate = calendarDateInTimeZone(now);
    toDate = fromDate;
  }
  if (fromDate > toDate) throw new ValidationError('fromDate must be on or before toDate');
  if (inclusiveDayCount(fromDate, toDate) > STAFF_WORK_DAY_CAP) {
    throw new ValidationError(`Date range cannot exceed ${STAFF_WORK_DAY_CAP} days`);
  }
  const statusRaw = source.status?.trim();
  let status: PackageVisitStatus | undefined;
  if (statusRaw) {
    const allowed = Object.values(PACKAGE_VISIT_STATUS);
    if (!allowed.includes(statusRaw as PackageVisitStatus)) {
      throw new ValidationError('status is not a package visit status');
    }
    status = statusRaw as PackageVisitStatus;
  }
  const limitRaw = source.limit?.trim();
  const limit = limitRaw ? Number(limitRaw) : 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > STAFF_WORK_LIMIT_MAX) {
    throw new ValidationError(`limit must be an integer from 1 to ${STAFF_WORK_LIMIT_MAX}`);
  }
  const offset = decodeStaffToken(source.nextToken);
  return {
    fromDate,
    toDate,
    ...(status ? { status } : {}),
    limit,
    offset,
  };
}

export function encodeStaffToken(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

export function decodeStaffToken(token: string | undefined): number {
  if (!token?.trim()) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as { offset?: unknown };
    if (!parsed || typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
      throw new Error('invalid');
    }
    return parsed.offset;
  } catch {
    throw new ValidationError('nextToken is invalid');
  }
}

export function staffDates(query: Pick<StaffWorkQuery, 'fromDate' | 'toDate'>): string[] {
  return eachDate(query.fromDate, query.toDate);
}

function knownDuration(minutes: number | undefined): minutes is number {
  return typeof minutes === 'number' && Number.isInteger(minutes) && minutes >= 1;
}

type StaffWorkRange = Pick<StaffWorkQuery, 'fromDate' | 'toDate'>;

function clampDate(date: string, from: string, to: string): string {
  if (date < from) return from;
  return date > to ? to : date;
}

function timestamp(value: string | undefined): string | undefined {
  return value && Number.isFinite(Date.parse(value)) ? value : undefined;
}

/** Same rules as partner-manager projection — terminal timestamps, else latest schedule history. */
export function staffVisitStatusAt(visit: PackageVisitRecord): string | undefined {
  switch (visit.status) {
    case PACKAGE_VISIT_STATUS.IN_PROGRESS: return timestamp(visit.startedAt);
    case PACKAGE_VISIT_STATUS.COMPLETED: return timestamp(visit.completedAt);
    case PACKAGE_VISIT_STATUS.MISSED: return timestamp(visit.missedAt);
    case PACKAGE_VISIT_STATUS.CANCELLED: return timestamp(visit.cancelledAt);
    case PACKAGE_VISIT_STATUS.BLOCKED: return timestamp(visit.blockedAt);
    case PACKAGE_VISIT_STATUS.SCHEDULED:
      return (visit.scheduleHistory ?? [])
        .filter((entry) => (
          (entry.action === 'scheduled' || entry.action === 'rescheduled')
          && timestamp(entry.at)
        ))
        .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))[0]?.at;
    default:
      return undefined;
  }
}

/**
 * Civil day a visit belongs to on the staff list, or undefined when it is not work for the range.
 *
 * Community visits carry scheduleStartDate/scheduleEndDate and no `schedule`; only legacy
 * exact-slot rows have `schedule.date`. An open range visit is due on every day it covers, so it
 * is listed on the first covered day of the query. A finished one stays on the day it was
 * finished and does not count towards later days of the same commitment.
 */
export function staffWorkDate(visit: PackageVisitRecord, range: StaffWorkRange): string | undefined {
  if (visit.schedule?.date) return visit.schedule.date;
  const start = visit.scheduleStartDate && visit.scheduleEndDate ? visit.scheduleStartDate : visit.serviceDate;
  const end = visit.scheduleStartDate && visit.scheduleEndDate ? visit.scheduleEndDate : visit.serviceDate;
  if (!start || !end) return undefined;
  const finishedAt = visit.completedAt ?? visit.missedAt ?? visit.cancelledAt;
  const date = finishedAt
    ? clampDate(calendarDateInTimeZone(new Date(finishedAt)), start, end)
    : clampDate(range.fromDate, start, end);
  return range.fromDate <= date && date <= range.toDate ? date : undefined;
}

/** Day, then arrival window, then community, then bay, then visitId. Unknown windows and bays sort last. */
export function compareAssignedVisits(
  left: PackageVisitRecord,
  right: PackageVisitRecord,
  range: StaffWorkRange,
): number {
  const windowStart = (visit: PackageVisitRecord) => describeWindowClock(visit.visitWindowSnapshot).windowStart ?? '99';
  return (staffWorkDate(left, range) ?? '').localeCompare(staffWorkDate(right, range) ?? '')
    || windowStart(left).localeCompare(windowStart(right))
    || (left.communityId ?? '').localeCompare(right.communityId ?? '')
    || Number(!left.parkingBay) - Number(!right.parkingBay)
    || (left.parkingBay ?? '').localeCompare(right.parkingBay ?? '', 'en', { numeric: true })
    || left.visitId.localeCompare(right.visitId);
}

export function assignedToCrews(
  visits: readonly PackageVisitRecord[],
  vendorId: string,
  crewIds: ReadonlySet<string>,
  range: StaffWorkRange,
): PackageVisitRecord[] {
  return visits.filter((visit) => (
    visit.vendorId === vendorId
    && visitHasDatedCommitment(visit)
    && visit.status !== PACKAGE_VISIT_STATUS.UNSCHEDULED
    && Boolean(visit.crewAssignment?.crewId)
    && crewIds.has(visit.crewAssignment!.crewId)
    && staffWorkDate(visit, range) !== undefined
  ));
}

export function staffWorkMetrics(visits: readonly PackageVisitRecord[]): StaffWorkMetrics {
  let completed = 0;
  let inProgress = 0;
  let remaining = 0;
  let missed = 0;
  let cancelled = 0;
  let blocked = 0;
  const durations: Array<number | undefined> = [];
  for (const visit of visits) {
    if (visit.status === PACKAGE_VISIT_STATUS.COMPLETED) completed += 1;
    else if (visit.status === PACKAGE_VISIT_STATUS.IN_PROGRESS) inProgress += 1;
    else if (visit.status === PACKAGE_VISIT_STATUS.SCHEDULED) remaining += 1;
    else if (visit.status === PACKAGE_VISIT_STATUS.MISSED) missed += 1;
    else if (visit.status === PACKAGE_VISIT_STATUS.CANCELLED) cancelled += 1;
    else if (visit.status === PACKAGE_VISIT_STATUS.BLOCKED) blocked += 1;
    if (visit.status !== PACKAGE_VISIT_STATUS.CANCELLED) durations.push(visit.durationMinutes);
  }
  const assigned = completed + inProgress + remaining + missed + blocked;
  const durationKnown = durations.every((minutes) => knownDuration(minutes));
  const estimatedMinutes = durationKnown && assigned > 0
    ? durations.reduce<number>((sum, minutes) => sum + (minutes ?? 0), 0)
    : undefined;
  return {
    assigned,
    completed,
    inProgress,
    remaining,
    missed,
    cancelled,
    blocked,
    durationKnown: assigned === 0 || durationKnown,
    ...(estimatedMinutes !== undefined ? { estimatedMinutes } : {}),
  };
}

export function staffShiftSummary(visits: readonly PackageVisitRecord[]): StaffShiftSummary {
  const metrics = staffWorkMetrics(visits);
  let firstStart: string | undefined;
  let firstEnd: string | undefined;
  let earliestStart: string | undefined;
  let latestEnd: string | undefined;
  for (const visit of visits) {
    const clock = describeWindowClock(visit.visitWindowSnapshot);
    if (!clock.windowTimeKnown || clock.allDay || !clock.windowStart || !clock.windowEnd) continue;
    if (!firstStart || clock.windowStart < firstStart) {
      firstStart = clock.windowStart;
      firstEnd = clock.windowEnd;
    }
    if (!earliestStart || clock.windowStart < earliestStart) earliestStart = clock.windowStart;
    if (!latestEnd || clock.windowEnd > latestEnd) latestEnd = clock.windowEnd;
  }
  return {
    assignedVisitCount: metrics.assigned,
    ...(earliestStart ? { startTime: earliestStart } : {}),
    ...(latestEnd ? { endTime: latestEnd } : {}),
    ...(firstStart && firstEnd ? { firstArrivalWindow: { startTime: firstStart, endTime: firstEnd } } : {}),
  };
}

export function communityProgress(
  visits: readonly PackageVisitRecord[],
  labels: readonly CommunityLabel[],
): StaffCommunityProgress[] {
  const byId = new Map(labels.map((label) => [label.communityId, label]));
  const counts = new Map<string, { assigned: number; completed: number }>();
  for (const visit of visits) {
    const communityId = visit.communityId?.trim();
    if (!communityId) continue;
    const row = counts.get(communityId) ?? { assigned: 0, completed: 0 };
    if (visit.status !== PACKAGE_VISIT_STATUS.CANCELLED) row.assigned += 1;
    if (visit.status === PACKAGE_VISIT_STATUS.COMPLETED) row.completed += 1;
    counts.set(communityId, row);
  }
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([communityId, row]) => {
      const label = byId.get(communityId);
      return {
        communityId,
        name: label?.name ?? communityId,
        ...(label?.locality ? { locality: label.locality } : {}),
        ...(label?.city ? { city: label.city } : {}),
        assignedCount: row.assigned,
        completedCount: row.completed,
      };
    });
}

export function toStaffAssignedVisit(
  visit: PackageVisitRecord,
  range: StaffWorkRange,
  context: {
    crews: ReadonlyMap<string, SchedulingCrew>;
    communities: ReadonlyMap<string, CommunityLabel>;
    singleDay: boolean;
  },
): StaffAssignedVisit | undefined {
  const crewId = visit.crewAssignment?.crewId;
  const scheduledDate = staffWorkDate(visit, range);
  if (!crewId || !scheduledDate) return undefined;
  const clock = describeWindowClock(visit.visitWindowSnapshot);
  const serviceName = visit.serviceName?.trim();
  const crew = context.crews.get(crewId);
  const communityId = visit.communityId?.trim();
  const communityLabel = communityId ? context.communities.get(communityId) : undefined;
  const parkingBay = visit.parkingBay?.trim();
  const statusAt = staffVisitStatusAt(visit);
  const blockers: StaffVisitBlocker[] = visit.status === PACKAGE_VISIT_STATUS.BLOCKED && visit.blockReason?.trim()
    ? [{ reason: visit.blockReason.trim() }]
    : [];
  const visitWindowId = visit.visitWindowId?.trim() || visit.visitWindowSnapshot?.visitWindowId?.trim();
  return {
    visitId: visit.visitId,
    planId: visit.planId,
    scheduledDate,
    ...(context.singleDay ? { date: scheduledDate } : {}),
    ...(visit.scheduleStartDate ? { scheduleStartDate: visit.scheduleStartDate } : {}),
    ...(visit.scheduleEndDate ? { scheduleEndDate: visit.scheduleEndDate } : {}),
    status: visit.status,
    ...(statusAt ? { statusAt } : {}),
    assignmentStatus: resolveAssignmentStatus(visit),
    ...(communityId ? {
      community: {
        communityId,
        ...(communityLabel?.name ? { name: communityLabel.name } : {}),
        ...(communityLabel?.locality ? { locality: communityLabel.locality } : {}),
        ...(communityLabel?.city ? { city: communityLabel.city } : {}),
      },
    } : {}),
    ...(visitWindowId ? {
      visitWindow: {
        visitWindowId,
        ...(visit.visitWindowName?.trim() ? { displayName: visit.visitWindowName.trim() } : {}),
        ...(clock.windowStart ? { startTime: clock.windowStart } : {}),
        ...(clock.windowEnd ? { endTime: clock.windowEnd } : {}),
        ...(clock.windowTimezone ? { timezone: clock.windowTimezone } : {}),
        ...(clock.allDay ? { allDay: true } : {}),
        ...(clock.crossesMidnight ? { crossesMidnight: true } : {}),
        windowTimeKnown: clock.windowTimeKnown,
      },
    } : {}),
    crew: {
      crewId,
      ...(crew?.name?.trim() ? { name: crew.name.trim() } : {}),
      ...(crew?.vanLabel !== undefined ? { vanLabel: crew.vanLabel } : {}),
    },
    vehicle: {
      ...(visit.vehicleId ? { vehicleId: visit.vehicleId } : {}),
      ...(visit.registrationNumber ? { registrationNumber: visit.registrationNumber } : {}),
      ...(visit.vehicleDisplayName ? { displayName: visit.vehicleDisplayName } : {}),
      ...(visit.vehicleType ? { vehicleType: visit.vehicleType } : {}),
      ...(parkingBay ? { parkingBay } : {}),
    },
    service: {
      serviceId: visit.serviceId,
      ...(serviceName ? { name: serviceName } : {}),
      ...(knownDuration(visit.durationMinutes) ? { estimatedMinutes: visit.durationMinutes } : {}),
    },
    blockers,
    crewId,
    ...(communityId ? { communityId } : {}),
    ...(visitWindowId ? { visitWindowId } : {}),
    ...(visit.visitWindowName?.trim() ? { visitWindowName: visit.visitWindowName.trim() } : {}),
    windowTimeKnown: clock.windowTimeKnown,
    ...(clock.allDay ? { allDay: true } : {}),
    ...(clock.crossesMidnight ? { crossesMidnight: true } : {}),
    ...(clock.windowStart ? { windowStart: clock.windowStart } : {}),
    ...(clock.windowEnd ? { windowEnd: clock.windowEnd } : {}),
    ...(clock.windowTimezone ? { windowTimezone: clock.windowTimezone } : {}),
    serviceId: visit.serviceId,
    ...(serviceName ? { serviceName } : {}),
    ...(knownDuration(visit.durationMinutes) ? { estimatedMinutes: visit.durationMinutes } : {}),
    ...(parkingBay ? { parkingBay } : {}),
    ...(visit.startedAt ? { startedAt: visit.startedAt } : {}),
    ...(visit.completedAt ? { completedAt: visit.completedAt } : {}),
    ...(visit.missedAt ? { missedAt: visit.missedAt } : {}),
    ...(visit.validationStatus ? { validationStatus: visit.validationStatus } : {}),
    ...(visit.status === PACKAGE_VISIT_STATUS.BLOCKED && visit.blockReason ? { blockReason: visit.blockReason } : {}),
  };
}

export function pageStaffWork(input: {
  staff: StaffCrewMemberView;
  /** The staff member's active crews. Those without work in the range are not returned. */
  crews: readonly SchedulingCrew[];
  visits: readonly PackageVisitRecord[];
  communities?: readonly CommunityLabel[];
  query: StaffWorkQuery;
  reason?: typeof STAFF_WORK_REASON.NO_CREW;
}): StaffAssignedWork {
  const filtered = input.query.status
    ? input.visits.filter((visit) => visit.status === input.query.status)
    : input.visits;
  const ordered = [...filtered].sort((left, right) => compareAssignedVisits(left, right, input.query));
  const working = new Set(ordered.map((visit) => visit.crewAssignment?.crewId));
  const metrics = staffWorkMetrics(ordered);
  const shift = staffShiftSummary(ordered);
  const communityLabels = input.communities ?? [];
  const communities = communityProgress(ordered, communityLabels);
  const page = ordered.slice(input.query.offset, input.query.offset + input.query.limit);
  const nextOffset = input.query.offset + input.query.limit;
  const singleDay = input.query.fromDate === input.query.toDate;
  const crewById = new Map(input.crews.map((crew) => [crew.crewId, crew]));
  const communityById = new Map(communityLabels.map((label) => [label.communityId, label]));
  return {
    timezone: OPERATIONS_TIMEZONE,
    ...(singleDay ? { date: input.query.fromDate } : {}),
    fromDate: input.query.fromDate,
    toDate: input.query.toDate,
    staffId: input.staff.staffId,
    staff: input.staff,
    shift,
    crews: input.crews.filter((crew) => working.has(crew.crewId)).map(toStaffCrew),
    communities,
    ...(input.reason ? { reason: input.reason } : {}),
    complete: true,
    ordering: STAFF_WORK_ORDERING,
    metrics,
    items: page.flatMap((visit) => {
      const item = toStaffAssignedVisit(visit, input.query, {
        crews: crewById,
        communities: communityById,
        singleDay,
      });
      return item ? [item] : [];
    }),
    nextToken: nextOffset < ordered.length ? encodeStaffToken(nextOffset) : null,
  };
}

export function emptyStaffWork(staff: StaffCrewMemberView, query: StaffWorkQuery): StaffAssignedWork {
  return pageStaffWork({
    staff,
    crews: [],
    visits: [],
    query,
    reason: STAFF_WORK_REASON.NO_CREW,
  });
}
