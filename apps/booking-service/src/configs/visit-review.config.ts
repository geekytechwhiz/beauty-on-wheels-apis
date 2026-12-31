/** Which service accepts new package-visit reviews. Only one may write at a time. */
export const PLAN_VISIT_REVIEW_OWNER = {
  BOOKING: 'booking',
  REVIEW_SERVICE: 'reviewService',
} as const;

/** Write `PackageVisit.*` outbox rows with visit completions. Off unless exactly `true`. */
export function packageVisitEventsEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return (source.PACKAGE_VISIT_EVENTS_ENABLED ?? '').trim().toLowerCase() === 'true';
}

/**
 * Write outbox rows for visit starts, moves, cancellations, crew changes, issues and plan billing.
 * Off unless exactly `true`. Separate from completions, which the review service also needs.
 */
export function lifecycleEventsEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  return (source.BOOKING_LIFECYCLE_EVENTS_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export function bookingOwnsVisitReviews(source: NodeJS.ProcessEnv = process.env): boolean {
  return (source.PLAN_VISIT_REVIEW_OWNER ?? '').trim() !== PLAN_VISIT_REVIEW_OWNER.REVIEW_SERVICE;
}
