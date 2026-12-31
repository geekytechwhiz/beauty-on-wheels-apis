# ADR-001: Dedicated review-service for customer reviews and service quality

**Status:** Proposed. Implemented locally for Phases 1 and 2, not deployed.
**Date:** 29 December 2026

## Decision

1. Create `apps/review-service` with its own table, `review-table-{stage}`.
2. Booking stays the authority for what was delivered: status, completion time, payment, crew, validation.
3. Booking announces completions through an outbox row written in the same transaction as the visit. The review-service then reads the authority again. It never trusts event order or event content.
4. Reviews, templates, policies and quality cases belong to the review-service. It never writes to Booking.

## Why not extend Booking

- Booking already stores a simple review (rating, comment, highlights) at `VISIT#{visitId}/REVIEW` and `BOOKING#{bookingId}/REVIEW`. It has no templates, revisions, cases, idempotency or events.
- The Booking stack had 479 of CloudFormation's 500 resources, 481 with this change. The routes in this brief do not fit.
- `vendor-issues` in Booking blocks completion and payout approval. A rating must never do that, so quality cases cannot reuse it.

## Ownership

| Concern | Owner |
|---|---|
| Visit status, completion, payment, crew and participants, completion validation | booking-service |
| Legacy one-time booking reviews (`/bookings/{bookingId}/reviews`) | booking-service, unchanged |
| Eligibility, reviews, revisions, templates, policies, customer issue reports, quality cases | review-service |
| Settlement, entitlement, capacity | unchanged; the review-service has no access to them |

## Consistency

- **Submit** is one `TransactWriteItems`: eligibility, unique subject head, review, revision 1, idempotency record, outbox. No network call happens inside it.
- **One review per visit** is guarded by the subject head, which has no TTL. It outlives the 30-day idempotency record.
- **Ordering** uses the Booking visit `version`. An older version never overwrites a newer one.
- **Late or lost events** heal themselves: opening the review form or submitting runs the same conditional projection as the consumer.
- **Pins.** Template version, policy, attribution and deadline are fixed when eligibility is first created, resolved as of `completedAt`. Later changes touch only validation, dispute and state.
- **Outbox** rows are published from the table stream. A scheduled sweep republishes anything still pending. Delivery is at least once.

## Visit review cutover

Two stores could accept a review for the same visit, so only one may write at a time. Booking's `PLAN_VISIT_REVIEW_OWNER` decides:

1. `booking` (default): existing behaviour, unchanged.
2. `reviewService`: Booking refuses new visit reviews with `409 REVIEW_MOVED`. Reads keep working.

Switch Booking first, wait for running requests to drain (over 30 seconds), then enable `REVIEW_WRITE_ENABLED`. The snapshot reports an existing Booking review, so a visit reviewed before the switch cannot be reviewed again.

To roll back, disable `REVIEW_WRITE_ENABLED` first, then set the owner to `booking`. Visits reviewed in between would then accept a second review in Booking, so prefer leaving Booking closed.

## Deviations from the brief

| Brief | Implemented | Reason |
|---|---|---|
| Enum values such as `ELIGIBLE`, `PACKAGE_VISIT` | `eligible`, `packageVisit` | Workspace wire-format rule. Issue, tag, metric and error codes stay `SCREAMING_SNAKE`. Booking's completion check is translated where its answer enters the service. |
| 410 for an expired review | `409 REVIEW_EXPIRED` | The shared error handler turns 410 into 500. |
| 503 for a source outage | `502 SOURCE_UNAVAILABLE` | The shared handler turns 503 into 500 and supports 502. |
| Stored `EXPIRED` state | Computed from `expiresAt` | No sweeper that could run late. The pending index is a range query, so expired items drop out at once. |
| `CONSUMER#name#hash` dedup rows | Not needed | The projection is idempotent on the source version. |
| `legacyBooking` as an issue subject | Not accepted yet | Booking has no execution snapshot for one-time bookings. Phase 3 decision. |
| Dedicated template and policy permission | Platform admin role | The platform authorises by role only. |
| Case severity, prompt and analytics policy | Not in the policy document yet | Added with the phases that read them. |

## Risks

- `serviceKey` in the catalog is free text entered by admins, so exterior, interior and full templates need a confirmed mapping before they can be seeded. Only the global template is seeded without one.
- The shared `EventBridgeAdapter` ignores `FailedEntryCount`. The review-service checks it. Booking's publisher does not, so a rejected completion event is lost, and eligibility then appears when the customer opens the visit.
- No load or live AWS test has been run.
