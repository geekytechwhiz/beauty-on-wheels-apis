import { ValidationError } from '@api-hub/utils';

import { SchedulingCrew } from './crew-assignment';
import { visitHasDatedCommitment } from './package-visit';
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
  VisitValidationStatus,
} from '../types/package-visit.types';

export const STAFF_WORK_DAY_CAP = 14;
export const STAFF_WORK_VISIT_CAP = SUMMARY_VISIT_CAP;
export const STAFF_WORK_REASON = {
  NO_CREW: 'noCrewAssignment',
} as const;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ACTIVE = 'ACTIVE';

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

export interface StaffCrewView {
  crewId: string;
  name: string;
  vanLabel: string;
  staff: StaffCrewMemberView[];
}

/** Public directory label. No association contact or address is read. */
export interface CommunityLabel {
  communityId: string;
  name: string;
  locality?: string;
  city?: string;
}

export interface StaffAssignedVisit {
  visitId: string;
  crewId: string;
  /** Day the visit is on this staff member's list. See staffWorkDate. */
  scheduledDate: string;
  scheduleStartDate?: string;
  scheduleEndDate?: string;
  communityId?: string;
  visitWindowId?: string;
  visitWindowName?: string;
  windowTimeKnown: boolean;
  allDay?: boolean;
  crossesMidnight?: boolean;
  windowStart?: string;
  windowEnd?: string;
  windowTimezone?: string;
  vehicle: {
    registrationNumber?: string;
    displayName?: string;
    vehicleType?: string;
  };
  serviceId: string;
  serviceName?: string;
  estimatedMinutes?: number;
  /** Bay label only. Absent when the customer never declared one. */
  parkingBay?: string;
  status: PackageVisitStatus;
  /** Server clock. Drives the in-progress timer. */
  startedAt?: string;
  completedAt?: string;
  missedAt?: string;
  validationStatus?: VisitValidationStatus;
  /** Present only while the visit is BLOCKED. */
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
  fromDate: string;
  toDate: string;
  staffId: string;
  /** The signed-in staff member. Sent even when nothing is assigned. */
  staff: StaffCrewMemberView;
  /** Only crews with work in the range. The full roster is not a shift. */
  crews: StaffCrewView[];
  /** Directory labels for the communities in the range. Missing when the directory has no name. */
  communities: CommunityLabel[];
  reason?: typeof STAFF_WORK_REASON.NO_CREW;
  /** Totals cover every matching visit in the range, including visits on later pages. */
  complete: true;
  /** Display order only. Not a wash sequence or optimized route. */
  ordering: 'list';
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
    staff: crew.staff.filter((member) => isActiveStatus(member.status)).map((member) => ({
      staffId: member.staffId,
      ...(member.name?.trim() ? { name: member.name.trim() } : {}),
    })),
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
  if (!Number.isInteger(limit) || limit < 1 || limit > 150) {
    throw new ValidationError('limit must be an integer from 1 to 50');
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

/** Day, then arrival window, then community, then bay. Unknown windows and bays sort last. */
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
    || (left.registrationNumber ?? '').localeCompare(right.registrationNumber ?? '')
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

export function toStaffAssignedVisit(visit: PackageVisitRecord, range: StaffWorkRange): StaffAssignedVisit | undefined {
  const crewId = visit.crewAssignment?.crewId;
  const scheduledDate = staffWorkDate(visit, range);
  if (!crewId || !scheduledDate) return undefined;
  const clock = describeWindowClock(visit.visitWindowSnapshot);
  const serviceName = visit.serviceName?.trim();
  return {
    visitId: visit.visitId,
    crewId,
    scheduledDate,
    ...(visit.scheduleStartDate ? { scheduleStartDate: visit.scheduleStartDate } : {}),
    ...(visit.scheduleEndDate ? { scheduleEndDate: visit.scheduleEndDate } : {}),
    ...(visit.communityId ? { communityId: visit.communityId } : {}),
    ...(visit.visitWindowId ? { visitWindowId: visit.visitWindowId } : {}),
    ...(visit.visitWindowName ? { visitWindowName: visit.visitWindowName } : {}),
    windowTimeKnown: clock.windowTimeKnown,
    ...(clock.allDay ? { allDay: true } : {}),
    ...(clock.crossesMidnight ? { crossesMidnight: true } : {}),
    ...(clock.windowStart ? { windowStart: clock.windowStart } : {}),
    ...(clock.windowEnd ? { windowEnd: clock.windowEnd } : {}),
    ...(clock.windowTimezone ? { windowTimezone: clock.windowTimezone } : {}),
    vehicle: {
      ...(visit.registrationNumber ? { registrationNumber: visit.registrationNumber } : {}),
      ...(visit.vehicleDisplayName ? { displayName: visit.vehicleDisplayName } : {}),
      ...(visit.vehicleType ? { vehicleType: visit.vehicleType } : {}),
    },
    serviceId: visit.serviceId,
    ...(serviceName ? { serviceName } : {}),
    ...(knownDuration(visit.durationMinutes) ? { estimatedMinutes: visit.durationMinutes } : {}),
    ...(visit.parkingBay?.trim() ? { parkingBay: visit.parkingBay.trim() } : {}),
    status: visit.status,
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
  const page = ordered.slice(input.query.offset, input.query.offset + input.query.limit);
  const nextOffset = input.query.offset + input.query.limit;
  return {
    timezone: OPERATIONS_TIMEZONE,
    fromDate: input.query.fromDate,
    toDate: input.query.toDate,
    staffId: input.staff.staffId,
    staff: input.staff,
    crews: input.crews.filter((crew) => working.has(crew.crewId)).map(toStaffCrew),
    communities: [...(input.communities ?? [])],
    ...(input.reason ? { reason: input.reason } : {}),
    complete: true,
    ordering: 'list',
    metrics,
    items: page.flatMap((visit) => {
      const item = toStaffAssignedVisit(visit, input.query);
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
