# 30 business notifications: what was built

30 December 2026. Working tree on branch `code-gen` (backend) and `dev-v2` (mobile).

> **Update, 1 January 2027.** The code has since been committed and deployed to DEV with its switches off. Changes since this report: plans sold on the legacy engine now publish `CustomerPlan.Activated` (C01, C02) and announce a refused payment once (C11), and a tap the Partner app has no screen for opens its notification centre. These three are local and not deployed. Current DEV state and next steps: [rollout](./rollout-and-operations.md#dev-on-1-january-2027-what-is-live-and-the-next-deploy). C09, C10 and C12 still need a V2 plan, because legacy plans cannot renew or be cancelled as a whole.

**Status on 30 December:** the code for all 30 rules is written and tested locally, from the business change to the screen it opens. **Nothing is committed, deployed or switched on, and no phone has received one of these notifications.** End-to-end tests on DEV and on physical phones have not been done.

Related: [gap matrix before the work](./business-notifications-gap-matrix.md), [rollout, monitoring and rollback](./rollout-and-operations.md), [Malayalam draft](./malayalam-copy-review.md).

## How it works

A business change saves its event in the same database transaction (Booking, Vendor). The event travels over the existing EventBridge bus to the existing queue of notification-service. A rule decides who is told, the text is filled in, and one inbox item is written. If a push is due, the existing dispatch queue sends it after checking access, preferences, quiet hours and expiry again. Daily rules read the day's visits and staff when they are due, so they are never based on an old copy.

Reused without a replacement: the notification service, its table, queues, device registry, receipts, the bus, and the outboxes of Booking and Vendor. One new timer function was added.

## The 30 rules

"Built" means backend rule, text and app destination exist and are covered by local tests.

| Rule | Trigger | Opens | State and limits |
|---|---|---|---|
| C01 Subscription active | `CustomerPlan.Activated` | Plan details | Built. Legacy plans included since 1 January |
| C02 Schedule confirmed | Same event | Upcoming washes | Built. Inbox only, because C01 pushes at the same moment. Legacy plans need a dated first wash |
| C03 Wash tomorrow | 7:00 PM | Upcoming washes | Built. One per customer for all cars |
| C04 Wash started | `PackageVisit.Started` | Wash details | Built |
| C05 Wash completed | `PackageVisit.Completed` | Wash and review form | Built. Replaces C04 |
| C06 Rescheduled | `PackageVisit.Rescheduled` | Wash details | Built. For V2 plans only a manager's transfer can cause it |
| C07 Cancelled | `PackageVisit.Cancelled` | Wash details | Built, but V2 visits cannot be cancelled one at a time today, so it fires for older visits only |
| C08 Vehicle access issue | `VisitIssue.Reported` | Wash details | Built |
| C09 Renewal due | `CustomerPlan.RenewalDue`, 3 days before | Plan details | Built |
| C10 Renewed | `CustomerPlan.Renewed` | Plan details | Built. One path that closes an already paid cycle writes no event |
| C11 Payment failed | `CustomerPlan.PaymentFailed` | Payment | Built. On legacy plans it depends on the Razorpay webhook of the Payment Service |
| C12 Cancelled | `CustomerPlan.Cancelled` | Plan details | Built |
| M01 New proposal | `CapacityProposal.Sent` | Proposal | Built |
| M02 Proposal deadline | 24 hours before | Proposal | Built. Dropped once answered |
| M03 Commitment active | `VendorCommitmentActivated` | Commitments | Built. Crew-minute commitments only |
| M04 Tomorrow's operations | 7:00 PM | Planning | Built. Does not include open issues or shortages |
| M05 Today's operations | 5:30 AM | Home | Built |
| M06 Staff unavailable | `StaffAvailability.Changed` | Planning, availability | Built. Only if their crew has work that day. The event is best effort, not in an outbox |
| M07 Crew understaffed | 6:30 PM | Crews | Built. The crews list opens, not the one crew |
| M08 Capacity shortage | `CapacityShortfallDetected` | Planning | Built. No event says a shortage ended, so it stays "action needed" |
| M09 Washes without a crew | 6:30 PM | Work | Built |
| M10 Issue or quality case | `VisitIssue.Reported`, `QualityCase.Opened` | Visit | Built. The issue part resolves itself, the quality case part cannot |
| S01 Availability request | 4:00 PM | Availability | Built. Only people with work who have not answered |
| S02 Availability reminder | 6:00 PM | Availability | Built |
| S03 Tomorrow's work | 7:00 PM | Schedule | Built |
| S04 Today's work | 5:30 AM | My Shift | Built |
| S05 Assignment changed | Crew change or reschedule | Schedule | Built. Automatic assignment is left to the daily summary |
| S06 Assignment removed | Crew change or cancel | Schedule | Built |
| S07 Window starts soon | 30 minutes before | My Shift | Built. Only where the window has a stored start time |
| S08 Reply on an issue | `VisitIssue.Updated` | My Shift | Built. The crew app has no issue screen |

Send times are defaults. 5:30 AM was my assumption. The 80% and 95% capacity alerts are not built: nothing in the system measures those thresholds yet, and the brief asked for them to stay disabled.

## Changes by service

| Service | What and why |
|---|---|
| `libs/event-platform` | Contracts for visits, billing, proposals and staff availability. Fixed a fault that mislabelled two review events, see below |
| booking-service | Events saved with start, reschedule, cancel, transfer, crew change, issue, renewal and payment failure (`domain/visit-events.ts`, `visit-issue-events.ts`, `plan-billing-events.ts`). An internal function that lists the paid visits of a date (`visit-agenda.service.ts`) |
| vendor-service | Proposal sent and closed events. `POST /internal/notification-recipients`, internal token only, IDs only |
| availability-service | Publishes staff availability changes |
| notification-service | The 30 rules, texts, recipient lookup, daily rules, replacing and closing of outdated items, real Expo sender |
| Customer app | Notification centre from the server inbox, with paging, read, read all, refresh and retry. Unread count on three bells. Taps open the right screen from the foreground, background, a closed app, and after sign-in. `plan` route accepts a plan ID |
| Partner app | Notification centre for managers and crew, the crew bell, a bell on the manager home, reading on tap. Registration and tap routing came from the parallel mobile work and were extended |
| Shared mobile library | `notification-inbox.ts`: one set of inbox endpoints for both apps |

**API docs.** OpenAPI and Postman were regenerated for notification-service and vendor-service. The vendor file was well behind its source, so its change also shows 23 routes that already existed. No route was removed.

**Database.** No new table or index. New record types in the notification table: threads, planned reminders and daily runs. Booking and Vendor use their existing outbox records, and the visit list reads the existing date index.

**Permissions.** notification-service may invoke two named functions. Nothing else was widened.

## Found on the way

**review-service on DEV publishes two events under the wrong name.** `QualityCase.Opened` goes out as `QualityCase.ReportAdded`, and `Review.Submitted` as `Review.Revised`, because event types shared one schema object. It is fixed in the code and needs a redeploy of review-service.

## Test results

Run on 30 December 2026 with DynamoDB Local where it applies.

| Suite | Result |
|---|---|
| notification-service | 191 of 191 passed. Type check and lint clean. `serverless package` succeeded |
| booking-service | 7 failures, all present before this work. The event suites were run again at the end: 61 of 61 |
| availability-service | 461 of 461 passed |
| review-service | 92 of 92 passed |
| vendor-service | 109 failures before and after. No new ones |
| event-platform | 2 failed tests and 3 failing suites, before and after |
| Customer app | 804 of 804 passed |
| Partner app | 1,250 passed, 9 failed, in `PlanWork.spec.tsx` and `submitted-confirmation.spec.ts`. The parallel mobile work reported the same 9 before the notification centre was added |

Commands, with `CAPACITY_DYNAMODB_LOCAL_ENDPOINT` and `BOOKING_DYNAMODB_LOCAL_ENDPOINT` set for the backend: `npx jest` inside each app folder.

## Acceptance tests T01 to T50

**Local** = an automated test passes. **Partly** = part of it is tested, with the rest explained. **None of them has been run on DEV or on a phone.**

| Tests | Coverage | Note |
|---|---|---|
| T01, T02, T05, T06, T08, T09 | Local | T09 is covered as route mapping and tap handling |
| T03, T04, T48 | Partly | No rule listens to those changes, and automatic assignment is tested as "left to the summary". Not run as a six-month purchase |
| T07 | Partly | The event is written in the completion's own transaction, so a refused completion writes none. No separate test |
| T10 | Partly | There is no review reminder, so nothing can repeat. The completion notice is sent once |
| T11, T12 | Local | The day's reminder is withdrawn unless another wash remains |
| T13 | Local | Unpaid visits are left out of the day's list |
| T14, T15, T16 | Local | |
| T17, T18, T19, T20, T21 | Local | |
| T22 | Partly | Reported daily as washes without a crew, not at the moment allocation fails |
| T23 | Local | Needs the review-service redeploy |
| T24, T25, T26, T27, T28, T29, T30 | Local | |
| T31, T32 | Local | |
| T33, T34, T35 | Local | |
| T36, T37 | Local | With a simulated notification library. A phone test is still needed |
| T38, T39, T41, T42, T43 | Local | |
| T40 | Local | Business services never call Expo. Sender failures are tested |
| T44 | Local | Offline sign-out is the exception, see the rollout document |
| T45 | Partly | Each stage has its own bus, table and project IDs. Can only be shown after deployment |
| T46 | Partly | Time zones and quiet hours across midnight are tested, a night window that crosses midnight is not |
| T47 | Local | |
| T49 | Partly | Works for issues, proposals and availability. Not for shortages and quality cases |
| T50 | Partly | Existing suites show no new failures. Not run on DEV |

## Physical phone test

Not done. When DEV is deployed, use test accounts and business data created in the portal and the apps:

1. Sign in on a phone, allow notifications, and check that the device registers.
2. Start a wash as crew. The customer gets C04, and the tap opens that wash.
3. Complete it. The customer gets C05, and the tap opens the review form.
4. Repeat a tap with the app open, in the background, closed, and signed out.
5. Sign out and trigger another event. Nothing arrives.
6. Sign in as someone else on the same phone. Only their notifications show.
7. Turn push off in the preferences. The inbox still fills, without a push.
8. Send a proposal and answer it. The manager gets M01, and no reminder follows.
9. Leave tomorrow unanswered as crew. S01 comes at 4:00 PM and S02 at 6:00 PM. Answer, and the request closes.
10. Do 2 and 3 on Android and iPhone, with a small screen and large text.

## What is still open

Decisions and access:

1. Approval to commit and to deploy to DEV.
2. A real Expo project for the partner app, with Firebase, and a new native build.
3. A fluent Malayalam reviewer. Manager messages are not drafted yet.
4. Who receives the monitoring alarms.

Product and backend gaps:

1. Staff visit lists and crew assignment on DEV were broken by commit `55e79220` when last checked on 28 December.
2. The customer app had no Razorpay checkout when last checked.
3. No single-visit cancel or reschedule for V2 plans.
4. No "resolved" event for quality cases and capacity shortages.
5. Managers means the vendor owner only. The system has no other manager role.
6. No per-category notification preferences.
