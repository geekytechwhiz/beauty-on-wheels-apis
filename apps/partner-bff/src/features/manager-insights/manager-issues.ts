import type { VendorCapacityOverview, VendorStaffAvailability } from '../../clients/availability-internal.client';
import type { ManagerOverview, ManagerVisit, SchedulingCrew } from '../../clients/partner-internal.client';
import { minutesUntil } from '../../shared/time';
import { isActiveBlocker } from '../manager-shared';
import {
  INSIGHT_ACTION as ACTION,
  INSIGHT_ISSUE_KIND as KIND,
  INSIGHT_SEVERITIES,
  type InsightAction,
  type InsightIssue,
  type InsightIssueKind,
  type InsightSeverity,
} from './manager-insights.types';

export interface IssueSources {
  overview: ManagerOverview;
  today: string;
  now: Date;
  communities: ReadonlyMap<string, string>;
  crews: ReadonlyMap<string, SchedulingCrew>;
  capacity?: VendorCapacityOverview;
  staff?: VendorStaffAvailability;
}

/** Booking also projects BLOCKED for a visit that a reported problem has stopped. */
const OPEN: ReadonlySet<string> = new Set(['SCHEDULED', 'IN_PROGRESS', 'BLOCKED']);
const isOpen = (visit: ManagerVisit) => OPEN.has(visit.status);

/** Everything that needs the manager, most urgent first. One entry per kind, day, community and crew. */
export function rankedIssues(source: IssueSources): InsightIssue[] {
  const issues = [
    ...blockers(source),
    ...source.overview.days.flatMap((day) => dayIssues(source, day.date, day.visits)),
    ...capacityIssue(source.capacity),
  ];
  return issues.sort((left, right) =>
    INSIGHT_SEVERITIES.indexOf(left.severity) - INSIGHT_SEVERITIES.indexOf(right.severity)
    || left.date.localeCompare(right.date)
    || (right.visitCount ?? 0) - (left.visitCount ?? 0));
}

export function countBySeverity(issues: readonly InsightIssue[]): Record<InsightSeverity, number> {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const issue of issues) counts[issue.severity] += 1;
  return counts;
}

/** Reported problems that stop a visit. Severity follows the visit day; an undated one counts as today. */
function blockers(source: IssueSources): InsightIssue[] {
  const visits = new Map(source.overview.days.flatMap((day) => day.visits.map((visit) => [visit.visitId, visit] as const)));
  return source.overview.issues.filter(isActiveBlocker).flatMap((issue): InsightIssue[] => {
    const visit = issue.visitId ? visits.get(issue.visitId) : undefined;
    // The visit is over or outside the days read here: nothing is blocked now.
    if (issue.visitId && (!visit || !isOpen(visit))) return [];
    const date = visit?.date ?? source.today;
    const communityId = visit?.communityId ?? issue.communityId;
    const visitCount = visit
      ? 1
      : communityId
        ? [...visits.values()].filter((item) => item.communityId === communityId && item.date === date && isOpen(item)).length
        : undefined;
    return [{
      kind: KIND.BLOCKED_VISITS,
      severity: date === source.today ? 'high' : 'medium',
      recommendedAction: ACTION.RESOLVE_ISSUE,
      date,
      ...(visitCount !== undefined ? { visitCount } : {}),
      ...refs(source, communityId, visit?.crewId),
      issueId: issue.issueId,
      issueType: issue.type,
      reportedAt: issue.createdAt,
    }];
  });
}

function dayIssues(source: IssueSources, date: string, visits: readonly ManagerVisit[]): InsightIssue[] {
  const isToday = date === source.today;
  const waiting = visits.filter((visit) => visit.status === 'SCHEDULED');
  const group = (
    kind: InsightIssueKind,
    severity: InsightSeverity,
    recommendedAction: InsightAction,
    items: readonly ManagerVisit[],
  ) => grouped(source, { kind, severity, recommendedAction, date }, items);
  const windowOver = (visit: ManagerVisit) => {
    if (!isToday || visit.window?.allDay) return false;
    const left = minutesUntil(date, visit.window?.endTime, source.now, source.overview.timezone);
    return left !== null && left <= 0;
  };
  return [
    ...group(KIND.OVERDUE_VISITS, 'critical', ACTION.OPEN_VISITS, waiting.filter((visit) => visit.crewId && windowOver(visit))),
    ...group(KIND.UNASSIGNED_VISITS, isToday ? 'critical' : 'medium', ACTION.ASSIGN_CREW, waiting.filter((visit) => !visit.crewId)),
    ...group(KIND.CREW_UNAVAILABLE, isToday ? 'critical' : 'high', ACTION.REVIEW_CREW,
      waiting.filter((visit) => visit.crewId && source.crews.get(visit.crewId)?.availabilityStatus === 'UNAVAILABLE')),
    ...staffIssues(source, date, waiting),
    ...group(KIND.WORK_REJECTED, 'high', ACTION.OPEN_VISITS, visits.filter((visit) => visit.reviewStatus === 'REJECTED')),
    ...group(KIND.MISSED_VISITS, 'medium', ACTION.OPEN_VISITS, visits.filter((visit) => visit.status === 'MISSED')),
    ...group(KIND.PENDING_REVIEW, 'low', ACTION.WAIT_FOR_PLATFORM, visits.filter((visit) => visit.reviewStatus === 'PENDING_REVIEW')),
  ];
}

/** Members who said they are off on a day their crew still has visits. */
function staffIssues(source: IssueSources, date: string, waiting: readonly ManagerVisit[]): InsightIssue[] {
  const off = source.staff?.days.find((day) => day.date === date)?.staff.filter((member) => member.status === 'unavailable') ?? [];
  const byCrew = new Map<string, typeof off>();
  for (const member of off) {
    for (const crewId of member.crewIds) byCrew.set(crewId, [...(byCrew.get(crewId) ?? []), member]);
  }
  return [...byCrew].flatMap(([crewId, members]): InsightIssue[] => {
    const visitCount = waiting.filter((visit) => visit.crewId === crewId).length;
    if (!visitCount) return [];
    return [{
      kind: KIND.STAFF_UNAVAILABLE,
      severity: date === source.today ? 'high' : 'medium',
      recommendedAction: ACTION.REVIEW_CREW,
      date,
      visitCount,
      ...refs(source, undefined, crewId),
      staff: members.map((member) => ({ staffId: member.staffId, ...(member.name ? { displayName: member.name } : {}) })),
    }];
  });
}

function capacityIssue(capacity: VendorCapacityOverview | undefined): InsightIssue[] {
  const short = (capacity?.dates ?? []).filter((day) => day.deficitMinutes > 0);
  if (!short.length) return [];
  const last = short[short.length - 1].date;
  return [{
    kind: KIND.CAPACITY_SHORTAGE,
    severity: 'high',
    recommendedAction: ACTION.REVIEW_CAPACITY,
    date: short[0].date,
    ...(last !== short[0].date ? { toDate: last } : {}),
    deficitMinutes: short.reduce((total, day) => total + day.deficitMinutes, 0),
  }];
}

function grouped(
  source: IssueSources,
  base: Pick<InsightIssue, 'kind' | 'severity' | 'recommendedAction' | 'date'>,
  visits: readonly ManagerVisit[],
): InsightIssue[] {
  const groups = new Map<string, ManagerVisit[]>();
  for (const visit of visits) {
    const key = `${visit.communityId ?? ''}|${visit.crewId ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), visit]);
  }
  return [...groups.values()].map((items) => ({
    ...base,
    visitCount: items.length,
    ...refs(source, items[0].communityId, items[0].crewId),
  }));
}

function refs(source: IssueSources, communityId?: string, crewId?: string): Pick<InsightIssue, 'community' | 'crew'> {
  const communityName = communityId ? source.communities.get(communityId) : undefined;
  const crewName = crewId ? source.crews.get(crewId)?.name : undefined;
  return {
    ...(communityId ? { community: { communityId, ...(communityName ? { displayName: communityName } : {}) } } : {}),
    ...(crewId ? { crew: { crewId, ...(crewName ? { displayName: crewName } : {}) } } : {}),
  };
}
