import { BookingError } from '../errors';
import { PACKAGE_VISIT_STATUS, type PackageVisitClaim, type PackageVisitRecord } from '../types/package-visit.types';
import { OPERATIONS_TIMEZONE, calendarDateInTimeZone } from './vendor-package-visits';

/** A place taken from the queue goes back to the team when the work has not started by then. */
export const VISIT_CLAIM_TTL_MINUTES = 120;

export const VISIT_QUEUE_STATE = {
  /** The visit still has a free place. */
  AVAILABLE: 'available',
  /** The caller holds a place. */
  MINE: 'mine',
  /** Colleagues hold every place. */
  TAKEN: 'taken',
} as const;
export type VisitQueueState = (typeof VISIT_QUEUE_STATE)[keyof typeof VISIT_QUEUE_STATE];

type ClaimedVisit = Pick<PackageVisitRecord, 'status' | 'claims' | 'requiredWorkers' | 'startedBy' | 'startedAt'>;

export function workersNeeded(visit: Pick<PackageVisitRecord, 'requiredWorkers'>): number {
  return Math.max(1, visit.requiredWorkers ?? 1);
}

/**
 * Places that count now. A place taken before the start lapses at `expiresAt`, or when its holder is no
 * longer an active member of the crew. Whoever started a visit holds a place, also on visits started
 * before places were recorded.
 */
export function effectiveClaims(visit: ClaimedVisit, now: Date, activeStaffIds?: ReadonlySet<string>): PackageVisitClaim[] {
  const started = visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED;
  const claims = (visit.claims ?? []).filter((claim) => (
    started
    || ((!claim.expiresAt || Date.parse(claim.expiresAt) > now.getTime()) && (!activeStaffIds || activeStaffIds.has(claim.staffId)))
  ));
  if (started && visit.startedBy && !claims.some((claim) => claim.staffId === visit.startedBy)) {
    return [{ staffId: visit.startedBy, claimedAt: visit.startedAt ?? '' }, ...claims];
  }
  return claims;
}

export function queueState(
  visit: ClaimedVisit,
  staffId: string,
  now: Date,
  activeStaffIds?: ReadonlySet<string>,
): VisitQueueState {
  const claims = effectiveClaims(visit, now, activeStaffIds);
  if (claims.some((claim) => claim.staffId === staffId)) return VISIT_QUEUE_STATE.MINE;
  return claims.length < workersNeeded(visit) ? VISIT_QUEUE_STATE.AVAILABLE : VISIT_QUEUE_STATE.TAKEN;
}

/** The visit with a place for `staffId`, or the same visit when they already hold one. Throws when none is free. */
export function withClaim(
  visit: PackageVisitRecord,
  staffId: string,
  now: Date,
  options: { started: boolean; activeStaffIds?: ReadonlySet<string> },
): PackageVisitClaim[] {
  const claims = effectiveClaims(visit, now, options.activeStaffIds);
  const settle = (claim: PackageVisitClaim): PackageVisitClaim => {
    if (!options.started) return claim;
    return { staffId: claim.staffId, claimedAt: claim.claimedAt };
  };
  if (claims.some((claim) => claim.staffId === staffId)) return claims.map(settle);
  if (claims.length >= workersNeeded(visit)) {
    throw visit.status === PACKAGE_VISIT_STATUS.IN_PROGRESS
      ? new BookingError('VISIT_ALREADY_STARTED', 'A colleague has already started this visit', 409, 'visitId', false)
      : new BookingError('VISIT_ALREADY_CLAIMED', 'A colleague has already taken this visit', 409, 'visitId', false);
  }
  const claim: PackageVisitClaim = {
    staffId,
    claimedAt: now.toISOString(),
    ...(options.started ? {} : { expiresAt: new Date(now.getTime() + VISIT_CLAIM_TTL_MINUTES * 60_000).toISOString() }),
  };
  return [...claims.map(settle), claim];
}

/** Future work stays in the shared queue, so nobody can reserve next week's visits. */
export function assertClaimDue(visit: PackageVisitRecord, now: Date): void {
  const date = visit.schedule?.date ?? visit.scheduleStartDate ?? visit.serviceDate;
  if (!date || date > calendarDateInTimeZone(now, OPERATIONS_TIMEZONE)) {
    throw new BookingError('VISIT_NOT_DUE', 'This visit can be taken from its service date', 409, 'visitId', false);
  }
}
