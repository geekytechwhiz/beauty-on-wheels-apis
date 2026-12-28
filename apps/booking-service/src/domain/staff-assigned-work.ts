import {
  PACKAGE_VISIT_STATUS,
  PackageVisitRecord,
} from '../types/package-visit.types';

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
