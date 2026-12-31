# Carish push notifications — Phase 0 evidence matrix

**Date:** 29 December 2026  
**Spec:** `Carish-Push-Notifications-Claude-Code-Specification (1).md`  
**Status:** Discovery only. Repositories inspected in source. Live AWS deployments and Expo credentials were not verified.  
**Baseline tests:** Not executed in this phase. Existing failures are not yet classified.

## Repositories

| Role | Path | Stack |
|---|---|---|
| Backend | `/Applications/Utilities/projects/agent-hub/beauty-on-wheels-apis` | Nx, Node 22, Serverless v3, Lambda, API Gateway, DynamoDB, EventBridge, SQS |
| Mobile | `/Applications/Utilities/projects/agent-hub/app-dev/beauty-on-wheels-mobile` | Expo SDK ~57, customer-app + partner-app, RTK Query, custom navigation |
| Admin | `/Applications/Utilities/projects/agent-hub/carish-portal/carish-admin` | React 19, MUI, RTK Query, Vite |
| Not Carish mobile | `/Applications/Utilities/projects/agent-hub/beatuty-on-wheels-app` | Unrelated Obytes starter |
| Not Carish admin | `/Applications/Utilities/projects/agent-hub/beauty-on-wheels` | Lustro Luxe / Beauty on Wheels web with mock inboxes |

`AGENTS.md` and `CLAUDE.md` are absent in the backend repo. Mobile engineering notes live in `.claude/CLAUDE.md` and are partly stale versus actual app packages.

Stale backend note: `docs/gap.report.md` still describes user-service and availability-service as scaffolds. Current source implements both. Treat handler/service source as authoritative.

## Communication capability today

| Source path + symbol | Current behavior | Spec/deployment discrepancy | Owner | Proposed change | Risk | Test |
|---|---|---|---|---|---|---|
| `apps/email-service` `email-notification.ts` | Consumes `Booking.Confirmed`, `VendorOnboarding.Submitted`, `VendorEmailVerification.Requested`, `Email.NotificationRequested` over SQS/EventBridge. SES templates and delivery table. | Email default region `us-east-1`; domain APIs deploy `ap-south-1`. Live bus region not verified. | email-service | Keep email as a channel adapter. Do not fold push inbox into email-service. | Cross-region consume if notification-service follows domain region. | Existing email consumer tests. |
| `apps/whatsapp-channel-service` `templates/registry.ts` | WhatsApp templates exist (`BOOKING_CONFIRMATION`, reminders, payment). HTTP send only. Marketing consent on WhatsApp conversation store. | Spec MVP: no SMS/WhatsApp fallback. Channel is not event-driven. Default region `us-east-1`. | whatsapp-channel-service | Adapter later. No fallback in Phase 1–2. | Accidental channel coupling. | WhatsApp unit tests exist; no domain-event tests. |
| `apps/user-service` `PreferencesService` GET/PUT `/users/{userId}/preferences` | Stores `whatsapp`, `sms`, `email`, `push`, optional `language`/`timezone`. Missing row defaults all channels true. Marketing consent rejected. PUT requires customer profile (`Customer profile not found`). | Spec: reuse operational `push`. Partner/staff preference ownership unverified for PUT. No consumer reads `push`. | user-service | Notification-service reads this via User API. Do not copy operational truth. Add marketing consent only with product approval. | Partner users without customer profile cannot persist preferences. | `preferences` handlers; mobile dummy topics still `USE_DUMMY_ACCOUNT_API = true`. |
| No `apps/notification-service` | No inbox, device registry, Expo tickets/receipts, rule registry, or push sender. | Spec Section 2 expected this gap. | new service | Create `notification-service` in this monorepo. See ADR-001. | New stack, IAM, secrets. | Phase 1 tests. |
| Customer `NotificationsScreen.buildNotifications` | Inbox cards derived from plan payment/status, including vehicle registration. | Spec: inbox from notification service; lock-screen/inbox must not leak registration. | customer-app | Replace derived inbox with notification API. Stop showing registration on notification cards. | Privacy and stale status. | Customer notification UI tests after wiring. |
| Customer `HomeScreen` bell | Comment: no notification-count API; `unreadNotificationCount={undefined}`. | Prototype bell exists; count is absent. | customer-app | Wire `GET /notifications/me/unread-count`. | Badge drift. | Bell count tests. |
| Partner `HomeKit.tsx` | Managers have no bell. Staff bell exists but `PartnerApp` does not pass `onOpenAlerts`. | Spec requires role-scoped centres. | partner-app | Add manager/crew notification centres and unread counts. | Cross-role leakage if scope is client-supplied. | Partner role tests. |
| `expo-notifications` | Absent in both apps. No permission prompt, token, or tap handler. iOS bundle IDs unset. Android packages and EAS project IDs exist. | Spec requires SDK-compatible expo-notifications and distinct Customer/Partner projects. | mobile | Add plugin, installationId, register/unregister, deep-link queue. | Expo Go cannot complete T45. | Real-device smoke later. |
| carish-admin `API_SERVICES` / `ROUTE_PATHS` | No communications module, templates, campaigns, or delivery history. Auth is ADMIN/ROOT only. | Spec Phase 4. | carish-admin | Add communications feature after backend admin APIs. | Admin RBAC is coarse today. | Admin route tests in Phase 4. |

## Event platform

Canonical envelope is `BaseEvent`: `eventId`, `eventType`, `eventVersion`, `timestamp`, `source`, `idempotencyKey`, `payload`, `meta` (`libs/event-platform/src/typings/base-event.types.ts`). Spec `CarishDomainEvent` is a semantic mapping. Adopt the existing envelope.

Shared bus export: `nv${stage}-bw-vendor-event-bus-name`. Booking publishes via DynamoDB stream of outbox inserts (`apps/booking-service/src/handlers/booking-confirmed-event.ts`).

| Source path + symbol | Current behavior | Discrepancy | Owner | Proposed change | Risk | Test |
|---|---|---|---|---|---|---|
| `CustomerPlan.Activated` payload in `customer-plan.events.ts` | Emitted once from activation outbox after visits materialize. Payload includes `vendorId`. | Usable for CUS-07 if notification copy strips vendor identity. No subscriber besides definition. | booking-service | Subscribe notification ingress. Customer copy omits vendor. Merge with payment success. | False activation if consumer treats payment HTTP success as activation. | T01, T02 |
| `CustomerPlan.Cancelled` | Outbox on paid-plan cancel. | CUS-14 can reuse this event. Visit cancel is separate and unpublished. | booking-service | Subscribe for plan cancellation. | Confusing plan vs visit cancel. | T12 gated until visit events exist |
| `CustomerPlan.ScheduleChanged` | Recurring weekday change from a later cycle. Not visit reschedule. | CUS-25 is visit reschedule, not this event. | booking-service | Do not map this to visit-rescheduled copy. Add visit-level events. | Wrong customer message. | Contract tests |
| `Booking.Confirmed` | On-demand booking confirmation email snapshot. | Spec: do not revive one-time jobs. | booking-service | Ignore for package-visit catalogue unless product reopens one-time jobs. | One-time revival. | T39 |
| Visit start/complete/miss | Plan route `PackageVisitsService.start/complete` and staff route `StaffVisitActionsService` both call `applyStart`/`applyComplete`/`applyMiss`. Status `SCHEDULED` → `IN_PROGRESS` → `COMPLETED`. No outbox. | Spec CUS-22/23 require canonical transition events once per durable change. | booking-service | Add transactional visit outbox on `applyStart`/`applyComplete`/`applyMiss` so both HTTP routes emit once. | Dual HTTP routes can otherwise double-notify. | T08, T09, T10 |
| `POST /customer-plans/{planId}/visits/{visitId}/reschedule\|cancel` | HTTP only. | CUS-25/26 blocked. | booking-service | Visit reschedule/cancel outbox with `scheduleVersion`. | Stale reminders. | T07 |
| `POST .../visits/confirm-schedules` `confirmSchedules` | Can return `PARTIAL` (`PACKAGE_SCHEDULE_STATE`). No event. | CUS-08 must not claim full schedule ready on PARTIAL. | booking-service | Emit schedule confirmation with `scheduleState` and confirmed visit ids only. | False “all washes scheduled”. | T03 |
| Payment confirm / Razorpay webhook | Activation is checkout saga; HTTP confirm is not the durable activation fact. Sandbox complete is DEV/STG. | CUS-32/35/36 need payment/refund events from booking. | booking-service | Emit payment-succeeded only after durable PAID; never notify activation until `CustomerPlan.Activated`. | Sandbox treated as production. | T01, T02 |
| Renewals `RENEWAL_STATUS` scheduled/due/paid/released; `PLAN_RENEWALS_ENABLED` default true; `RENEWAL_LEAD_DAYS` default 3 | Renewal state lives on the plan. No renewal due/paid/failed/expired events found. | CUS-09/11/12/13 are G. Code is further along than the original OpenAPI export. | booking-service | After verifying worker transitions, add owner events. Do not invent expiry literals. | Reminding unpaid reserved cycles. | T04, T12 |
| `POST /capacity-proposals/{proposalId}/send` | DRAFT → SENT. No EventBridge event. | MGR-08 blocked. | vendor-service | Proposal sent/revised/expired outbox. | Notify on DRAFT. | T13 |
| `VendorCommitmentActivated/Updated/Cancelled` | Transactional outbox publisher `capacity-commitment-outbox.publisher.ts`. Availability consumes. | MGR-13 can subscribe to `VendorCommitmentActivated`. | vendor-service | Notification consumer of existing event. Strip internals from manager copy as needed. | Duplicate with proposal accept. | T14 |
| `CapacityShortfallDetected` | Published by `workforce-rebalance.service.ts`. No notification consumer. Payload has crew-minute `shortfallMinutes`. | MGR-21/24 can start from this event. High-utilization 80/95 bands are not events. | availability-service | Consume shortfall. Utilization bands need owner formula + hysteresis, not vehicle counts. | Noisy recrossing; Capacity V2 may still be shadow. | T15, T16 |
| Staff availability | Availability owns `GET/PUT /staff/me/availability/{date}` and manager list. Statuses `available` \| `unavailable` \| `notConfirmed`. Time zone `Asia/Kolkata`. No events. Declarations never cancel visits. | Spec assigned availability to Vendor; repo owner is availability-service. STF-01/02 can schedule from this API. | availability-service | Keep Availability as owner. Add declaration-changed event. Reminders read `notConfirmed`. | Second source of truth if notification stores YES/NO. | T18 |
| Issues `/ops/issues/{issueId}/request-action\|resolve` | HTTP. Statuses include `ACTION_REQUIRED`, `RESOLVED`. No events. | CUS-27, MGR-EXC, STF-ISSUE blocked. | booking-service | Issue transition outbox. Read of a notification never resolves an issue. | T28 |
| Settlements `POST /ops/settlements/statements/{statementId}/mark-paid\|hold` | HTTP. Statuses `APPROVED`/`PAID`/`HELD`. No events. | MGR-SET blocked. mark-paid records external payment. | vendor-service | Settlement outbox. Copy must not claim payout execution. | T42 |
| Support tickets create/list/get | No reply/resolve write. | CUS-SUP blocked. | user-service | Product/API for support response before that rule. | Invented ticket events. | T28-equivalent |
| Identity `AuthenticationService.postlogout` | Cognito sign-out + `deleteAllSessions`. No event. Authorizer context has `identityId`, `userId`, roles, permissions; no `sessionId`. | Device revoke safety net missing. | identity-v1-service | Session-revoked outbox. Notification APIs bind session from token lookup or new claim; never from body. | Shared-device leak. | T25 |
| `docs/gap.report.md` `VendorOnboarding.Submitted` | Email consumes it. Current vendor-service `publishEvent` sites are commitment, staff/vendor provisioning, email verification. | Publisher may be missing. Not a push P0. | vendor-service | Out of push pilot unless onboarding rules are enabled. | Stale docs. | T44 |

## Domain facts to preserve

- Package visit statuses: `UNSCHEDULED`, `SCHEDULED`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`, `MISSED`, `BLOCKED` (`package-visit.types.ts`). These remain SCREAMING_SNAKE on the booking wire.
- Plan statuses: `PENDING_PAYMENT`, `AWAITING_FIRST_JOB`, `ACTIVE`, `CANCELLED`.
- Confirm-schedules can return `PARTIAL`.
- Capacity V2 flags default conservative (`CAPACITY_ENGINE=legacy`, inventory `shadow`). Notifications must not treat reserved six-month inventory as paid visits.
- Customers never see vendor identities. `CustomerPlan.Activated` includes `vendorId` for internal routing only.
- Booking notification service must not change eligibility, assignment, or entitlement.

## Mobile navigation keys (actual, not invented)

Customer custom routes (`apps/customer-app/src/app/navigation/routeTypes.ts`):

- `visit-detail` (`planId`, `visitId`)
- `visits` tab `upcoming`
- `plan`
- `plan-payment`
- `payments-support` / `support`
- `catalog` / `service-detail` / `package-booking`
- `account` + `notifications` / `preferences`

Partner routes live in `PartnerApp.tsx` (`proposals`, `proposal-detail`, `work-queue`, `work-visit`, `mgr-crews`, `plan-work`, `ops-issue`, `mgr-finance`, `staff-shift`, `staff-job`, availability on My Shift / staff account).

Deep-link schemes exist (`beauty-on-wheels-customer`, `beauty-on-wheels-partner`) with no inbound parser. Notification taps must call the existing navigators after auth.

## Feature flags

No central flag service. Notification flags should be environment variables defaulting OFF, for example:

- `NOTIFICATIONS_INGEST_ENABLED`
- `NOTIFICATIONS_PUSH_ENABLED`
- `NOTIFICATIONS_SCHEDULER_ENABLED`
- `NOTIFICATIONS_SHADOW_MODE`

Push stays independently disableable from inbox ingest.

## Unverified in this phase

- Live EventBridge bus region and whether email-service currently receives booking events in DEV.
- Expo/FCM/APNs credentials.
- Physical-device builds.
- Existing Jest baseline pass/fail counts.
- Deployed OpenAPI versus source for every service.
