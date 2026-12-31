# Phase 0 gap matrix

**Date:** 29 December 2026. Based on source code. No live AWS account, deployed API or device was checked.

## Repositories

| Role | Path | Branch | Changed here |
|---|---|---|---|
| Backend | `agent-hub/beauty-on-wheels-apis` | `code-gen` | Yes |
| Customer and Partner apps | `agent-hub/app-dev/beauty-on-wheels-mobile` | `dev-v2` | No |
| Admin portal | `agent-hub/carish-portal/carish-admin` | `dev` | No |

All three have uncommitted work from other tasks, which was left alone.
`agent-hub/beauty-on-wheels` and `agent-hub/beatuty-on-wheels-app` are not part of this product.
The OpenAPI exports used are those in the admin repo's `reference/api-spec`. The HTML prototypes named in the brief were not found on disk.

## Can it be extended?

| Asked about | Answer |
|---|---|
| Booking review | No. Kept as it is for one-time bookings; its package-visit variant is replaced at cutover. |
| Operational issues | No. An open issue blocks completion and payout approval, which a rating must never do. |
| notification-service | Later (Phase 5). It exists as uncommitted work with its flags off. |
| Event outbox | Yes. Booking's outbox and the shared event contracts were extended. |
| Partner BFF | Later (Phase 5), for partner-facing reads. |
| Role model | Partly. Platform admin is a role check. There are no fine-grained permissions for review staff. |
| Service taxonomy | Partly. `serviceKey` is free text, so templates per service need a confirmed mapping. |

## Matrix

| Source | Contract | Observed | Missing | Owner | Risk | Test |
|---|---|---|---|---|---|---|
| Booking `reviews.service.ts` `submit` | `POST/GET /bookings/{bookingId}/reviews` | Used by the Customer app (`AccountScreens.tsx`) | Nothing for this scope | booking-service | Must not change | Existing Booking suite |
| Booking `reviews.service.ts` `submitPlanVisit`, `getPlanVisit` | `POST/GET /customer-plans/{planId}/visits/{visitId}/review` | **The brief says no package-visit review exists. One does.** No Idempotency-Key, accepts string ratings, 403 to non-owners, returns `vendorId`. No client caller found | Templates, edits, cases, events | Moves to review-service | Two writers for one visit | `visit-review-integration.spec.ts` |
| Booking `package-visits.service.ts` `applyComplete` | Both completion routes | One shared method for the plan and staff routes. No event | `PackageVisit.Completed` | booking-service | Must commit with the visit | `visit-review-integration.flow.spec.ts` |
| Booking `visit-completion.service.ts` `review` | `POST /ops/package-visits/{visitId}/completion-review` | Final approve or reject; visit stays `COMPLETED`; sets payout eligibility. No event | `PackageVisit.CompletionReviewed` | booking-service | Payout logic must not change | Same |
| Booking visit and plan records | None | Completion, payment and crew facts are stored, with no read for other services | Execution snapshot | booking-service | Exposes crew ids, so invoke by IAM only | Same |
| Booking `vendor-issues.repository.ts` `listBlockingVisitIssues` | `/ops/issues` | Blocks completion and approval | Non-blocking quality case | review-service | Reuse would hold payouts | `api.flow.spec.ts`, service issues |
| Booking stack | None | 481 of 500 CloudFormation resources after this change | Room for new routes | booking-service | Next features need a split | Offline package |
| Catalog `serviceKey` | None | Free text, for example `interior_clean`, `full_wash`, `exterior-wash` | Mapping to template kinds | Product and catalog | Wrong form shown | Seed test |
| `libs/utils` `error.middleware.ts` | Error envelope | 410 and 503 become 500 | None | Platform | 409 and 502 used instead | API tests |
| `libs/event-platform` `EventBridgeAdapter` | None | Does not check `FailedEntryCount` | Check for rejected entries | Platform | A rejected Booking event is lost | review-service uses its own checked client |
| Customer app `VisitCompletion/data/visitCompletionDummyApi.ts` | None | Completion screen runs on dummy data | Real API | Customer app, Phase 4 | Dummy data must not ship | Later |
| Customer app `PaymentsSupport/data/paymentsSupportDummyApi.ts` | None | Dummy visit issues. Real reports go to `POST /users/{userId}/support-tickets` | `/me/service-issues` | Customer app, Phase 4 | Two report channels | Later |
| Customer app | None | `expo-notifications` is not installed | Push prompts | Phase 5 | None now | Later |
| Admin portal | Booking types include reviews | No review or quality screen found | Templates, reviews, cases | Admin, Phase 4 | Low ratings unanswered | Later |

## Test baselines before any change

| Suite | Before | After |
|---|---|---|
| booking-service with DynamoDB Local, load test excluded | 7 failed, 569 passed | the same 7 failed, 580 passed |
| event-platform | 2 failed, 179 passed (3 suites fail) | identical |
| notification-service with DynamoDB Local | 103 passed | 103 passed |
| review-service with DynamoDB Local | did not exist | 92 passed |
| partner-bff, user-service | 93 and 66 passed | not rerun, not touched |
| vendor-service | 109 failed, 539 passed, 25 skipped | not rerun, not touched |

The 7 Booking failures existed before: three price mismatches (`BookingChangesService`, create booking, `CustomerPlansService`), one community bookings vendor filter, and three in `VendorPackageVisitsService`.

The repo's `validate:serverless` policy check reports 101 violations across 13 services and is not enforced by a commit hook here.
Two are in review-service: the signing secret comes from the environment so it stays out of command lines, and there is no health endpoint, as in most services.
Two are new in Booking, whose switches all use the environment.
