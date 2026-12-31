# Phases 1 and 2: backend

## What is built

**review-service** (`apps/review-service`, new): 17 HTTP functions, 3 workers, one table, one queue, two dead-letter queues, three alarms.

| Routes | Purpose |
|---|---|
| `GET /me/review-eligibility` | Visits waiting for a review |
| `GET /me/package-visits/{visitId}/review-context` | Form, eligibility and existing review |
| `POST /me/package-visits/{visitId}/review` | Submit |
| `GET /me/reviews`, `GET/PATCH /me/reviews/{reviewId}` | History, detail, edit |
| `POST/GET /me/service-issues`, `GET /me/service-issues/{caseId}` | Report a problem, with or without a review |
| `/admin/review-templates…`, `/admin/review-policies` | Versioned forms and policy |

**booking-service** (additive, off by default):
- `PackageVisit.Completed` and `PackageVisit.CompletionReviewed`, written in the same transaction as the visit.
- `getVisitExecutionSnapshot`, a read-only function that is called by IAM only.
- `PLAN_VISIT_REVIEW_OWNER`, which stops Booking's own visit reviews at cutover.
- A read-only report of the visit reviews Booking already holds.

Settlement, entitlement, payment and capacity code was not changed. Completing a visit with the event switch on stores the same visit as before, plus one outbox row.

## Access patterns

Table `review-table-{stage}`: on demand, encrypted, point-in-time recovery. No request scans the table.

| Need | Keys | Consistency |
|---|---|---|
| Eligibility of a visit | `SUBJECT#PACKAGE_VISIT#{visitId}` / `ELIGIBILITY` | Strong |
| One review per visit | same / `REVIEW`, never expires | Strong, conditional |
| Open case per visit and problem | same / `CASE#{group}` | Strong, conditional |
| Review and its revisions | `REVIEW#{id}` / `META`, `REV#{n}` | Strong |
| Case and its history | `CASE#{id}` / `META`, `ACTION#{time}#{id}` | Strong |
| Template, draft, versions | `TEMPLATE#{id}` / `META`, `DRAFT`, `V#{n}` | Strong |
| Template or policy at a time | `SCOPE#{scope}` or `POLICY#{scope}` / `EFFECTIVE#{time}`, newest not later | Strong |
| Retry of a request | `IDEMP#{hash}` / `META`, expires after 30 days | Strong |
| Daily report limit | `CUSTOMER#{id}` / `ISSUE_LIMIT#{day}` | Conditional |
| A customer's pending visits | GSI1 `CUSTOMER#{id}#PENDING` by deadline | Eventual |
| A customer's reviews and cases | GSI1 `CUSTOMER#{id}#REVIEWS`, `#CASES` by time | Eventual |
| Template list | GSI1 `TEMPLATES` | Eventual |
| Unpublished events | GSI2 `OUTBOX_PENDING#{0-3}`, keys only | Eventual, row is read again |

Phase 3 adds staff queues for cases and reviews. They need new index partitions, not new tables.

## Events

| Event | From | Consumed by |
|---|---|---|
| `PackageVisit.Completed`, `PackageVisit.CompletionReviewed` | booking-service | review-service |
| Review, service issue and template events (`review.events.ts`) | review-service | Nobody yet |

Payloads carry ids, versions, times and the decision. They hold no comment, contact, location, vehicle or crew data.

## Checks that were run

| Check | Result |
|---|---|
| review-service tests, DynamoDB Local | 92 passed |
| New Booking tests, 4 of them on DynamoDB Local | 11 passed |
| Real Booking code joined to real review-service code in one process | Passed, details below |
| Type-check and lint | review-service clean. No new error in Booking's changed files |
| `serverless package`, both services, network blocked | Passed; every handler loads from the bundle |
| Packaged switches | All `false`, community list empty, Booking owner `booking` |
| Packaged role | Own table, one Booking function, one event bus, own queues. X-Ray uses `*`, as AWS requires |

**Joined run.** Booking completed a visit. Its EventBridge entry was delivered twice to the real consumer and made one eligibility. The customer saw the visit, another customer got 404, and a 1-star review was accepted. The plan and visit were identical before and after the review. A later rejection kept the review and closed the visit for new ones. Both services shared one local table, and EventBridge, SQS and the Lambda call were simulated. This was a one-off script and is not in the repository.

**Not checked:** deployed AWS resources, real sign-in, load, and any client.

## Acceptance evidence

Files: **A** `api.flow.spec.ts`, **D** `domain.spec.ts`, **W** `workers.spec.ts`, **C** `booking-visits.client.spec.ts` in review-service; **B** `visit-review-integration*.spec.ts` in Booking.

| Criterion | Evidence | State |
|---|---|---|
| E: one eligibility for repeated completions | A, B | Tested |
| E: planned, missed and unpaid visits refused | A, D | Tested |
| E: pending completion check allowed, payout unchanged | B, D | Tested |
| E: rejection disputes the review and stops new ones | A, D | Tested |
| E: late and reordered events converge | A | Tested |
| E: Booking unavailable means nothing is accepted | A, C | Tested |
| E: deadline exact to 1 ms, equality is expired | A, D | Tested |
| E: reassigned crew keeps the original performer | A | Tested |
| E: inactive plan or vendor does not revoke | Neither state is read | By design, no test |
| T: precedence, start time, pinning, parallel publish, invalid ids, service applicability | A, D | Tested |
| R: rating rules, unknown, duplicate and too many answers | A, D | Tested |
| R: same key same result, also after the deadline; other body 409 | A | Tested |
| R: 20 parallel requests give one review | A | Tested |
| R: stale edit 409, one review after the idempotency record is gone | A | Tested |
| Q: report without a review, after the deadline; same problem joins one case | A | Tested |
| Security: owner-only with equal 404, admin-only routes, no internal fields | A | Tested |
| Outbox: partial failure, repair, dead letters | W | Tested |
| Migration: dry run counts and leaves one-time bookings out | B | Tested on sample rows only |
