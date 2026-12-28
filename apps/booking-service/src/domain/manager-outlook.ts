import type { PackageVisitRecord } from '../types/package-visit.types';
import { PACKAGE_VISIT_STATUS } from '../types/package-visit.types';
import type { PlanExceptionRecord } from '../types/plan-schedule.types';
import { PLAN_EXCEPTION_KIND } from '../types/plan-schedule.types';
import { entitlementBlocker } from './visit-eligibility';

export interface WorkloadTotals {
  visits: number;
  minutes: number;
  /** Reserved for a renewal that is not paid yet: planned, but nobody may start it. */
  paymentPendingVisits: number;
  paymentPendingMinutes: number;
  unassignedVisits: number;
}

export interface OutlookGroup extends WorkloadTotals {
  /** Absent for work without a crew. */
  crewId?: string;
  communityId?: string;
  visitWindowId?: string;
  visitWindowName?: string;
}

export interface OutlookDay extends WorkloadTotals {
  date: string;
  groups: OutlookGroup[];
}

const empty = (): WorkloadTotals => ({ visits: 0, minutes: 0, paymentPendingVisits: 0, paymentPendingMinutes: 0, unassignedVisits: 0 });

/** Open work of one day per crew, community and window. Finished, missed and cancelled visits are not workload any more. */
export function outlookDay(date: string, visits: readonly PackageVisitRecord[]): OutlookDay {
  const total = empty();
  const groups = new Map<string, OutlookGroup>();
  for (const visit of visits) {
    if (visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED && visit.status !== PACKAGE_VISIT_STATUS.IN_PROGRESS && visit.status !== PACKAGE_VISIT_STATUS.BLOCKED) continue;
    const crewId = visit.crewAssignment?.crewId;
    const key = [crewId ?? '', visit.communityId ?? '', visit.visitWindowId ?? ''].join('|');
    const group = groups.get(key) ?? {
      ...empty(),
      ...(crewId ? { crewId } : {}),
      ...(visit.communityId ? { communityId: visit.communityId } : {}),
      ...(visit.visitWindowId ? { visitWindowId: visit.visitWindowId } : {}),
      ...(visit.visitWindowName ? { visitWindowName: visit.visitWindowName } : {}),
    };
    groups.set(key, group);
    for (const target of [total, group]) add(target, visit, !crewId);
  }
  return {
    date,
    ...total,
    groups: [...groups.values()].sort((left, right) => sortKey(left).localeCompare(sortKey(right))),
  };
}

function add(target: WorkloadTotals, visit: PackageVisitRecord, unassigned: boolean): void {
  const minutes = Math.max(0, visit.durationMinutes ?? 0);
  if (entitlementBlocker(visit) === null) {
    target.visits += 1;
    target.minutes += minutes;
    if (unassigned) target.unassignedVisits += 1;
  } else {
    target.paymentPendingVisits += 1;
    target.paymentPendingMinutes += minutes;
  }
}

const sortKey = (group: OutlookGroup) => [group.communityId ?? '~', group.visitWindowId ?? '~', group.crewId ?? '~'].join('|');

/** What a vendor may see of a plan's problems. Refund questions stay with the platform. */
export function vendorException(record: PlanExceptionRecord) {
  if (record.kind === PLAN_EXCEPTION_KIND.CANCELLATION_REVIEW) return null;
  const { planId, communityId, kind, code, message, affectedFromDate, openedAt, updatedAt } = record;
  return { planId, ...(communityId ? { communityId } : {}), kind, code, message, ...(affectedFromDate ? { affectedFromDate } : {}), openedAt, updatedAt };
}
