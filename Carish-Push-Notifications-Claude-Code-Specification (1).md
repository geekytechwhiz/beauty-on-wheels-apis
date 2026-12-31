# Carish | Push notification platform
## Senior microservices architect implementation specification for Claude Code

**Version:** 1.0 · 29 December 2026  
**Scope:** Backend, Customer app, Partner app (Manager and Crew), Admin portal  
**Status:** Implementation brief; project exports reviewed, repository implementation and live deployment not verified.

## 1. Agent mandate

Act as a Principal Microservices Architect, AWS Serverless Engineer, Senior TypeScript Engineer, Expo React Native Architect, Security Engineer and QA Lead. Implement an enterprise-grade, reusable notification capability for Carish (beauty-on-wheels), beginning with repository discovery and a written gap analysis. Deliver working code, infrastructure, contract documentation, migration plan, tests and a release runbook; do not stop at pseudocode or a design document.

Repositories expected (verify names and locations): `beauty-on-wheels-apis` (Nx monorepo, Node/TypeScript, Serverless v3, AWS Lambda, API Gateway, DynamoDB, EventBridge, SQS and custom authorizer), `beauty-on-wheels-mobile` (Expo React Native, Redux Toolkit/RTK Query, Customer and Partner app entry points), and `beauty-on-wheels` / `carish-admin` (React/TypeScript/MUI/RTK Query/Vite). Examine AGENTS.md, CLAUDE.md, package manifests, Nx graph, deployed OpenAPI exports, event platform, shared authorizer/IAM, serverless configuration, tests, feature flags and actual navigation paths first. Follow local conventions rather than introducing competing frameworks.

**Non-negotiable product constraints:** Carish owns customer communication; vendors fulfil platform-owned packages. Customers never see vendor identities. Manager and crew data is vendor/assignment scoped. Preserve Capacity V2 crew-minute inventory, automatic assignment, community overlap rules and existing package cadence/entitlement semantics. For evergreen plans, notification scheduling is based only on committed, paid/eligible service visits, not six-month reservation inventory. Support flexible Morning, Night and Weekend windows; do not promise exact service time. Do not revive one-time jobs or vendor package/window authoring in Partner app. Never modify business eligibility or allocation from the notification service.

**Execution contract:** Produce a Phase 0 evidence matrix with source path + symbol/operationId, current behavior, deployment/spec discrepancy, owner, proposed change, risk and test. Reuse existing services/packages if functionally suitable. If a communication service already exists, extend it rather than duplicating it; document ADR. Missing evidence is not permission to invent endpoints or mock production data. Implement gaps in their owning service only as required; stop for product decisions that change entitlement, payment or other established rules. No commits, destructive migration, credential changes, live bulk sending or deployment without explicit authorization. Feature flags default OFF. Keep a baseline of existing test failures and distinguish regressions.

## 2. Source review: verified contract surface vs gaps

All seven OpenAPI exports (v1.0.0), their seven matching Postman collections and three HTML prototypes in the project sources were reviewed for relevant interfaces. “Verified” below means present in the supplied export/prototype, **not verified live or in code**. The Postman collections corroborate relevant paths but are not evidence of successful executions. Source names are the numbered workspace copies; use actual repo paths when generating traceability.

| Source | Verified relevant capability | Implementation implication / gap |
|---|---|---|
| 04-openapi.json / 03-postman.json — Availability | Slot holds, vendor availability/working hours, community availability | Export reflects legacy slot surface, not proven Capacity V2 bucket, high-utilization or shortage events. Inspect current capacity inventory/outbox. |
| 06-openapi.json / 05-postman.json — Booking | Customer plans/payment confirmation; plan visits list/detail, scheduling, rescheduling, cancellation, start/complete; vendor package visit summary, operations summary, assignments; staff assigned visits and start/complete/miss; vendor/ops issues and completion review | Primary lifecycle producer. Canonical event once per durable state transition across both staff and plan routes. Renewal, refund, subscription cancel/pause/resume, rolling generation and paid-cycle model not demonstrated by this export. |
| 08-openapi.json / 07-postman.json — Identity | /otp/verify, /me, /auth/logout, /auth/refresh-token, /sessions, DELETE /sessions/{sessionId}, roles/permissions | Device association and revocation must integrate with authenticated user/session lifecycle; token/device APIs not present. |
| 10-openapi.json / 09-postman.json — Catalog | Admin package publish/pause/resume/archive, PUT /admin/packages/{packageId}/sales-controls/{communityId}, GET /packages, /packages/{packageId} | Package discovery/serviceability events require verified eligibility and marketing consent; publishing alone is insufficient. |
| 12-openapi.json / 11-postman.json — User | GET/PUT /users/{userId}/preferences, community membership, support ticket creation/list/detail | Reuse operational preferences. PUT replaces preference values; whatsapp/sms/email/push required; optional language/timezone. Missing preference row defaults channels enabled per contract. Marketing consent explicitly excluded/rejected. Verify partner/staff ownership support: PUT documents customer profile not found. No support response/resolve write in supplied export. |
| 14-openapi.json / 13-postman.json — Vehicle | GET/POST /vehicles, GET/PUT/DELETE /vehicles/{vehicleId}, default vehicle, vehicle types | Authorized vehicle context for detail screen only; do not leak full registration or parking location in push. |
| 16-openapi.json / 15-postman.json — Vendor | /vendors/me, onboarding/status, coverage approval, proposals, commitments, staff and crews, capacity change requests, settlement statements | Resolve active membership/roles, authoritative proposals and assignment recipients. No staff tomorrow-availability confirmation endpoint in export. Settlement mark-paid records out-of-band payment; do not claim payment execution. |
| 01-beauty-on-wheels-customer-experience-v2-5-.html | Header notification bell, Notifications screen, profile/preferences, booking, payment, service in progress/complete and support states | Reuse current visual language, adapt outdated provider-selection or one-time journeys to Carish-managed model. Prototype UI is not API proof. |
| 02-carish-partner-app-prototype.html | Manager/staff switch, crew setup, date-scoped assignments, work windows, wash execution, finance; explicitly illustrative/no live API | Add role-scoped notification centre and navigation to actual assignment screens; avoid manual allocation assumptions. |
| 17-carish-complete-journey-preserved.html | Manager dashboard, proposals, accepted work, commitments, planning, crew tasks, exceptions, payout and onboarding | Align deep links and notification cards with modern partner workflow, including operational exception centre. |

### High-confidence contract details to preserve

- Booking `POST /customer-plans/{planId}/payments/{paymentId}/confirm` (confirmcustomerplanpayment) verifies the Razorpay callback and activates the plan. Sandbox complete is DEV/STG only; never treat sandbox results as production payments. Confirm authoritative payment/webhook and activation transition in code.
- The exported CustomerPlan status enum contains PENDING_PAYMENT, AWAITING_FIRST_JOB, ACTIVE; paymentStatus contains PENDING, PAID. Do not introduce new state literals based on the brief without finding current domain definitions.
- `POST /customer-plans/{planId}/visits/confirm-schedules` can return PARTIAL; never say the full schedule is ready if some visits remain unscheduled.
- `POST /customer-plans/{planId}/visits/{visitId}/reschedule` reserves replacement before releasing original, requires Idempotency-Key. Cancellation releases reservation without consuming entitlement.
- `POST /staff/me/package-visits/{visitId}/start|complete|miss` uses authenticated staff; start SCHEDULED -> IN_PROGRESS; completion consumes entitlement once and respects checklist/blocking issues. Miss does not consume entitlement. GET /staff/me/package-visits scopes to active crew membership; windowTimeKnown can be false and cross-midnight windows are represented.
- `POST /capacity-proposals/{proposalId}/send` DRAFT -> SENT; `POST /vendors/{vendorId}/capacity-proposals/{proposalId}/accept` and ops accept-counter create commitment after validation. Emit on committed transitions only.
- `POST /ops/issues/{issueId}/request-action|resolve` requires Idempotency-Key; ACTION_REQUIRED still blocks completion; RESOLVED removes block. Reading a notification never resolves an issue.
- `POST /ops/settlements/statements/{statementId}/mark-paid` records approved -> paid with transfer reference; payment itself is external.
- No dedicated Notification Service/API, Expo integration, push tickets/receipts, event schemas or device registry are confirmed by these exports. No proof of staff availability write contracts, manager BFF routes, renewal/expiry events or newer Capacity V2 APIs here. Verify repo before implementation; create documented owner-service capabilities if approved and absent.

## 3. Architecture and ownership

```mermaid
flowchart LR
  B[Booking / payment owner] --> O[Transactional domain outbox]
  V[Vendor] --> O
  A[Availability V2] --> O
  C[Catalog / User / Identity] --> O
  O --> E[Existing EventBridge bus]
  E --> IQ[Notification ingress SQS + DLQ]
  IQ --> R[Rule / recipient resolver Lambda]
  R --> N[(Notification DynamoDB)]
  R --> S[Scheduled intents]
  ES[EventBridge Scheduler tick] --> J[Due-intent dispatcher]
  S --> N
  N --> J
  J --> N
  N --> D[Durable dispatch outbox]
  D --> Q[Push delivery SQS + DLQ]
  Q --> W[Delivery Lambda]
  W --> X[Expo Push Service]
  X --> F[FCM / APNs]
  F --> M[Customer / Partner apps]
  W --> N
  ES --> P[Receipt poller]
  P --> X
  P --> N
  M --> API[Authenticated Notification API]
  AD[Admin portal] --> API
  API --> N
```

- Notification service owns notification rules, locale templates, user inbox, category preferences (if not added to User), tokens/installations, timed intents, dispatch/delivery attempts, receipts, campaign workflow, consent only if not already owned elsewhere, and communications audit. It does not own bookings, scheduling, crews, payments, package rules or capacity.
- User Service owns existing operational channel settings, locale and timezone; one canonical marketing-consent owner (prefer User), separate from transactional defaults. Avoid copying preference truth into competing stores; bounded cache with invalidation only if necessary.
- Identity owns auth/session revocation. Booking owns eligibility and visit/payment/issue events. Vendor owns staff membership, workforce responses, proposals/commitments/settlements. Availability owns supply and shortage threshold truth. Catalog owns saleability; User owns community membership.
- Route source events through existing event platform/outbox. Producer transaction includes business update and outbox where supported. Never publish from mobile or rely on HTTP success or retries alone. If outbox not present, implement durable transactional outbox in owner service with reconciliation (no dual-write gap).
- Prefer same-region service calls/read models for recipient and state rechecks, least privilege service principals and bounded batch queries. Avoid cross-service DynamoDB writes or direct table reads; use documented APIs, events and owned projections, not distributed transactions.
- Standard SQS with at-least-once semantics; use conditional processing and source version guards. FIFO only if measurable ordering need and supported pattern; never assume globally ordered events.
- Separate queues/concurrency for transactional, scheduled and bulk traffic so campaigns cannot starve operations. DLQ per lane; partial batch failures, retry/jitter, appropriate visibility timeout, redrive authorization and reconciliation. Reuse existing infrastructure where safe.
- Independent service deployment within existing Nx/Serverless conventions. Inspect CloudFormation resource headroom and split-stack usage. Stage/account/region isolation and explicit environment variables for app IDs, project IDs, queue URLs and event bus; no hardcoded URLs, credentials or account IDs. Do not export secrets in OpenAPI.

## 4. Domain event contract (proposed; adopt actual shared envelope)

```ts
type CarishDomainEvent<T> = {
  eventId: string;            // stable across publication attempts
  eventType: string;          // semantic durable change, versioned separately
  schemaVersion: 1;
  source: string;             // allowlisted domain service
  environment: 'dev' | 'stg' | 'prod';
  occurredAt: string;         // UTC ISO timestamp
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;  // monotonic if owner supports it
  correlationId: string;
  causationId?: string;
  detail: T;                  // minimal IDs and necessary business facts
};
type VisitChanged = {
  visitId: string; planId: string; customerUserId: string;
  communityId: string; vendorId?: string; crewId?: string;
  serviceDate: string; // local date from authoritative schedule
  visitWindowId: string; scheduleVersion: number;
  previousStatus?: string; status: string;
};
```

Treat all event names below as proposed semantic mapping, not evidence that an event exists. Use existing event types/schema versions where semantically equivalent. Validate events, source, stage, version and size; quarantine unknown/invalid payloads, add schema evolution tests, log correlation without PII. Do not add private customer location/registration/payment details to event payloads. Resolve authoritative current eligibility at dispatch. Store recipient snapshot plus current authorization checks.

## 5. Notification catalogue and implementation matrix

P0 = launch candidate; P1 = next increments; P2 = future. D = direct contract in exports (event wiring still needs verification); G = gap/current repo verification required; H = hybrid (read/write contract exists, additional scheduler/aggregation/eligibility required). Use rule codes as stable identifiers and document source operation IDs. Define every rule in typed registry: category, event/schedule, audience resolver, priority, template version, locale, route/action, dedup identity, TTL, quiet-hours and suppression. Produce actual registry and fixture coverage for all enabled rules.

### Customer

| Rule / priority | Trigger (semantic event or schedule) | Recipient / action route | Evidence |
|---|---|---|---|
| CUS-07 P0 | subscription.activated after payment and activation | Owner / subscription details | D |
| CUS-08 P0 | schedule.confirmed, all relevant eligible visits confirmed; batch | Owner / upcoming washes | D |
| CUS-19 P0 | Tomorrow eligible wash, local 19:00 day before | Owner / upcoming washes | H |
| CUS-22 P0 | visit.started after committed IN_PROGRESS | Owner / visit detail | D |
| CUS-23 P0 | visit.completed after canonical completion and entitlement consumption | Owner / visit detail | D |
| CUS-25 P0 | visit.rescheduled, committed new schedule | Owner / visit detail | D |
| CUS-26 P0 | visit.cancelled | Owner / visit detail | D |
| CUS-27 P0 | actionable access issue confirmed | Owner / issue or visit details | H |
| CUS-09 P0 | 3 days before authoritative renewal due | Owner / subscription | G |
| CUS-11 P0 | subscription.renewed, paid cycle | Owner / subscription | G |
| CUS-12/33 P0 | renewal or initial payment failure, consolidated by attempt/cycle | Owner / payment recovery | H/G |
| CUS-14 P0 | subscription.cancelled | Owner / subscription | G |
| CUS-04 P0 | community.serviceable (eligible, not just directory ACTIVE) | Eligible users / catalogue | G |
| CUS-13 P0 | subscription.expired | Owner / subscription | G |
| CUS-24 P0 | confirmed significant delay; never infer exact ETA | Owner / visit | G |
| CUS-28/29 P0 | vehicle unavailable / approved replacement visit | Owner / visit | H/G |
| CUS-32/35/36 P0 | payment successful / confirmed refund initiation/completion | Owner / payment history; merge activation | H/G |
| CUS-SUP P0 | support response, action required, resolved | Ticket owner / ticket | G |
| CUS-01–03,05–06,10,15–17,18,20–21,30–31,34,37 P1/P2 | onboarding, offers, abandoned checkout, extra reminders, pause/resume, pricing, arrival, feedback, invoice | Owner / relevant screen | H/G |

First pilot customer launch: prioritize first 12 rows. Additional P0 requirements are not silently dropped: record readiness or blocked reasons and product signoff before general release. Never push six months of reserved capacity or every materialized row.

### Partner manager

| Rule / priority | Trigger | Recipient / destination | Evidence |
|---|---|---|---|
| MGR-08 P0 | proposal.sent | Active authorized manager / proposal | D |
| MGR-09/10 P0 | proposal due approaching, still actionable; max 2 per revision | Manager / proposal | H |
| MGR-26 P0 | tomorrow operations summary 19:00 | Manager / planning | H |
| MGR-27 P0 | today's operations summary before first window | Manager / work | H |
| MGR-34 P0 | staff unavailable for assigned work | Manager / workforce | G |
| MGR-36/37 P0 | understaffed / replacement required | Manager / crew | G |
| MGR-21/24 P0 | forecast actual capacity shortage | Manager + ops / capacity | G |
| MGR-22/23 P0 | allocation failed / conflict | Manager + ops / exception or capacity | G |
| MGR-EXC P0 | blocking issue/action required, including access, quality, complaint | Assigned manager / exception detail | H |
| MGR-13 P0 | commitment activated | Manager / commitment | D |
| MGR-03/05/06/07 P0 | onboarding terms required, approved, coverage approved, compliance issue | Manager / onboarding/coverage | H/G |
| MGR-12/15/16/25 P0 | proposal revised, capacity change approved/rejected, extra capacity requested | Manager / proposal/commitment | D/H |
| MGR-28/29/30/35 P0 | crew late to start, behind or unresolved work, staff response overdue | Manager / work or workforce | H/G |
| MGR-18–20 P1 | grouped new allocation; 80%/95% threshold crossings | Manager / capacity | G |
| MGR-01/02/04/11/14/17/31–33/38–40 P1 | onboarding, proposal expired, commitment ending, opportunities, progress, staffing change | Manager / relevant screen | H/G |
| MGR-SET P0/P1 | statement held/bank issue (P0); generated/approved/paid/adjusted, weekly earnings (P1) | Financially authorized manager / settlement | D/H |

Do not send manager a message per routine wash or every new subscription. Consolidate per vendor/community/window/operational date; display only active scoped totals. Crew-minute thresholds use committed inventory minus blocked/allocated amounts with owner-defined formula, not vehicle count; apply hysteresis and cooldown. Send on entering a band, avoid noisy recrossings, reset using verified recovery state.

### Partner crew

| Rule / priority | Trigger | Recipient / destination | Evidence |
|---|---|---|---|
| STF-01 P0 | Tomorrow availability requested 16:00, only eligible scheduled staff | Active staff / availability | G |
| STF-02 P0 | Still unanswered 18:00 | Staff / availability | G |
| STF-07 P0 | Tomorrow workload 19:00 | Staff assigned to active crew / work | H |
| STF-08 P0 | Today's work before first window | Staff / work | H |
| STF-09 P0 | Assigned date/community/window changes | Affected current and former assignees as appropriate; no future details to removed staff | H |
| STF-WINDOW P0 | Window reminder 30 min before known approximate start | Staff / current work | H |
| STF-11 P0 | assignment cancelled | Previously affected authorized staff / work | H |
| STF-ISSUE P0 | Manager/ops response or action request on blocked assigned wash | Currently assigned staff / visit or issue | H |
| STF-04/12/13 P0 | crew membership changed, new community, replacement wash | Active authorized staff / work | H/G |
| STF-START/REMAIN P0 | window start grace elapsed, unresolved workload nearing end | Assigned staff / work | H |
| STF-03/06 P1 | confirmed availability or no work (in-app only for confirmation; available day optional) | Staff / availability/calendar | G |
| STF-05/10 P1 | eligible extra work, grouped workload update | Staff / work | H/G |

Crew availability requires Vendor (or verified existing workforce owner) to own date-scoped response, submission deadline, membership validation, YES/NO/UNANSWERED, idempotent updates, timestamp/version and audit. If missing, propose owner API with authenticated self scope and no vendor/staff ID from body; create corresponding response and reminder cancellation events. Crew notification action must not create a separate availability source of truth.

### Product grouping, copy and rules

- Initial launch shortlist from product brief = 12 customer, 10 manager, 8 crew rule families; expand as gaps are closed. Preserve refunds, cancellation, access exception and other P0s as explicit tracked launch/release dependencies. Do not silently deem P0 fulfilled solely because template exists.
- Customer reminders combine same-day vehicles per customer; if one visit cancels, recalculate grouped copy and suppress if no eligible visit remains. Schedule confirmation is grouped per plan/cycle; avoid per-row push. Combine initial payment success and activation; handle activation delayed by presenting accurate payment status, not falsely claiming activated.
- Manager exceptions are grouped by incident, workforce gap, community/date/window, or assignment version; alert ops for unresolved capacity/assignment gaps. Staff targeted only to active assigned crew, not all vendor users. Removed staff normally lose access immediately; if still authorized send only generic cancellation notice, otherwise suppress.
- Template examples: “Your wash is tomorrow” / “Your wash is scheduled for the Morning window. Please ensure your vehicle is accessible.”; “Your car is ready” / “Your Carish wash is complete.”; “New proposal received” / “Review a new Carish business proposal.”; “Confirm tomorrow’s availability” / “Please confirm whether you can work tomorrow.” No provider branding, exact ETA, registration, phone, flat/parking location, issue-sensitive notes, amount or secrets on lock screen.
- English (en-IN) and Malayalam (ml-IN) at launch if reviewed by fluent staff; fallback to English, configurable. Avoid translating ids, dates stored UTC, or route names. Locale-specific plural/date formatting; verify Malayalam font/layout on actual devices. Hindi later subject to workforce need.
- Preferences: operational push off -> inbox still created for eligible operational events, no push. OS denial -> inbox remains. Marketing separately explicit opt-in, default off; suppress marketing inbox and push for unconsented recipients. Read state not task state. Critical only bypass configured app quiet hours if policy allows, never OS permissions or operational opt-out. Keep consent version/time/source and withdrawal audit.
- Default timezone = authoritative community/service timezone for operations, user timezone for personal notices, Asia/Kolkata fallback for pilot; store UTC and original local date/time/timezone. Daily summaries scheduled by local operational day even if night window crosses midnight.
- Proposed defaults: 16:00 crew request, 18:00 reminder, 18:30 manager workforce check, 19:00 customer/manager/crew next-day reminders; renewal 3 days before due; 30 minutes before known crew window; customer quiet hours 21:00–07:00; 2 marketing/week between 10:00–19:00, 1 feedback/week, 2 proposal/availability reminders max. Configurable and versioned, no mobile hardcoding. If customer schedules same day after reminder cutoff, skip stale reminder or use approved immediate schedule confirmation. Service-critical events during actual service window may use approved quiet-hour exception. Unknown window time -> no exact-time reminder; use date summary.
- No notification triggers on reservation, outbox replay, migration/backfill, dry run, shadow inventory or unpaid future renewal. All dispatch revalidates eligibility, current schedule/version, consent, role and expiry. A resolved task or changed schedule invalidates pending notifications. Never mark notification as operational action completion.

## 6. Persistence and access patterns (proposed)

Use one dedicated notification DynamoDB table (existing naming/encryption conventions). Separate heavy delivery/campaign storage only if volume or retention warrants; ADR required. On-demand first pilot, PITR, encryption, TTL on eligible records, structured entityType, timestamps, version, stage isolation. Production reads must use Query/Get or BatchGet; no scans, full table filters or cross-service writes. Keys shown are logical patterns; adapt to existing conventions. Encode composite identifiers safely.

| Entity | PK | SK | Access / GSI |
|---|---|---|---|
| Inbox | USER#userId#APP#appId#SCOPE#scopeId | N#createdAtUTC#notificationId | Reverse time pagination; scopeId includes role/vendor context or customer identity. GSI unread sparse: same scoped PK + time SK, removed on read. |
| Inbox lookup | same scope PK | ID#notificationId | Direct Get maps to inbox SK for read mutation; transaction create with inbox. |
| Counter + read watermark | same scope PK | META | Strong read count and read-all watermark/version; transactional count updates. |
| Installation | INSTALL#appId#installationId | META | Unique active owner/session, permission, project ID, platform, token hash, encrypted token, token generation, app version, lastSeen/revokedAt. GSI active user/app/scope -> installations. |
| Token owner guard | TOKEN#appId#sha256(token) | OWNER | Conditional unique token binding; stage/table isolation; never raw token in key. |
| Idempotency | DEDUP#hash(canonical business key) | META | Conditional put; points to logical notification or suppression decision; TTL >= replay/semantic validity horizon. |
| Scheduled intent | INTENT#intentId | META | Stable business key and expected source revision; GSI DUE#shard#time bucket -> dueAt#intentId (pending/retry only); task status, lease, expiry. |
| Intent resource index | RESOURCE#type#id | INTENT#kind#intentId | Query/cancel/rematerialize on owner changes; transactionally maintain references. |
| Dispatch outbox | OUTBOX#shard | dueAt#messageId | Query due work, lease, published state; DynamoDB Streams or existing outbox relay + periodic reconciliation. |
| Delivery | NOTIF#notificationId | DEV#installationId#tokenGeneration | Conditional per-target lease, attempt count, provider ticket, last error; GSI pending receipt bucket/shard and next poll time. |
| Delivery attempt | NOTIF#notificationId | ATTEMPT#deviceId#attemptNo | Limited retention and redacted diagnostics; never store raw token in attempts. |
| Template | TEMPLATE#ruleCode#locale | V#version | Immutable version, variable schema, draft/published status; pointer to active. |
| Rule/config | RULE#ruleCode | META / V#version | Config, active version, effective time, optimistic update, actor. |
| Category preferences | USER#userId#APP#appId#SCOPE#scopeId | PREF | Only category override if approved; operational push overall setting from User. |
| Campaign | CAMPAIGN#id | META / AUDIT#time#id | Created/approved actor, segment, snapshot, status, schedule, aggregate counters; admin history GSI by time/state. |
| Campaign recipient | CAMPAIGN#id#shard | USER#id#APP#app#scope | Idempotent fanout, cursor, outcome, consent recheck. |
| Frequency cap / grouping | AUDIENCE#scope#ruleGroup#period | META | Transactional conditional cap; group membership/version; cap scope per user/device policy, not per device by default. |

Required access patterns:
1. One authenticated user's app/role/vendor scoped recent inbox with opaque cursor binding query parameters, filters and scope. For category/unread filtering implement suitable sparse GSI or bounded Query+filter with correct continuation semantics; do not count with unbounded pagination.
2. Get notification by ID within scope; mark read idempotently, decrement exactly once; concurrent reads and inserts safe.
3. Mark-all-read with explicit snapshot cutoff. Recommended design: META watermark and unread count plus transactional compare/version; mark-all updates watermark while preserving newer notifications; unread state derived from created ordering + explicit read marker; clean up old unread GSI asynchronously. Define exact concurrent counter transitions (e.g. transactional compare META revision, capture high-water key, reset count for <= cutoff only, retry on conflict; monotonic write ordering or server-issued sequence). Readers exclude <= watermark; prevent decrement of already-watermarked item; reconcile drift. Avoid naive count=0 across racing inserts. Tests prove correctness, including GSI lag, expiry and stale cursor. If watermark complexity conflicts with existing pattern, use bounded paginated mark-all with operation state and exact count, document UX.
4. Register/rotate/revoke installation atomically with token ownership guard and generation; find all active installs for authorized recipient. Session revocation queries by session ID via index or existing session-to-install mapping; never scan. Revocation of one device does not revoke another unless global logout.
5. Query due intents / receipts per bounded shard and time bucket; handle stale GSI and missed windows via persisted checkpoint/watermark + overlap and reconciliation. No permanent sweeps.
6. Get attempts by notification, failed deliveries by time/status index, campaign lists and fanout status. Batch fanout bounded and chunked; do not single-partition hotspot large audience. Never use DDB TTL as a scheduler or authorization revocation mechanism.
7. Retention proposed: inbox 90 days, delivery attempts 30–90 days, campaign audit/dedup longer according to replay policy and business/privacy retention approval. Expired records hidden at query/dispatch time; TTL eventual physical cleanup. Counters reconcile before/after expiry. Deletion/account privacy lifecycle included.

## 7. Idempotency, ordering and durable dispatch

- Business semantic IDs, not random delivery IDs: e.g. visit start/completion `rule|visitId|transitionVersion|userId|app|scope`, reminder `rule|user|localServiceDate|groupWindow|groupRevision`, subscription `rule|planId|billingCycleId|paymentAttemptId (where relevant)`, proposal `rule|proposalId|revision|threshold|recipient`, campaign `campaignId|recipientScope`. Distinguish legitimately repeated transitions/renewals. Use hashed keys and canonical normalization. Source event id alone insufficient when two routes emit same transition.
- On ingest, validate, resolve rule and recipient, then transact dedup guard + inbox ID/item + counter + durable dispatch outbox or intent. Suppression/no recipients audited safely. If push disabled still persist operational inbox. Avoid crash window between DB write and SQS send; outbox relay can re-send safely. On duplicate event, retrieve prior decision and recover missing delivery rather than simply return.
- Persist per-recipient/per-device dispatch state with lease and token generation. Revalidate authorization, preference, expiry, schedule/aggregate version before send; use conditional version rules to suppress stale start after completion, outdated reminder after reschedule, obsolete assignment after membership change, and old campaign after cancellation. For authoritative owner unavailable, fail closed/retry sensitive outbound dispatch within validity; no stale push.
- Provider submission is not exactly-once: timeout after accepted request can produce duplicate visible OS pushes if retried. Distinguish known failed vs ambiguous send, store UNKNOWN/AMBIGUOUS status; bounded retry policy by urgency/expiry with documented tradeoff; never retry terminal receipt merely because user did not open. Same notificationId in payload, app-side dedup for foreground/inbox, provider collapse/tag where platform supports (not guarantee). Logical inbox exactly once; external push best effort.
- SQS partial-batch response; transient errors exponential backoff+jitter; permanent schema/payload/auth config failures quarantine and alert; DLQ redrive only with authorization and semantic version/expiry recheck. Set concurrency limits and delivery lane fairness. Do not dispatch expired data on replay.

## 8. Scheduling design

Use EventBridge Scheduler periodic tick (e.g. every minute) + sharded due-intent index; prefer this over creating schedules for all six-month visits. Existing scheduling mechanism can be reused if proven. Per-campaign one-off schedule optional, still backed by durable intent. No long SQS delay for weeks/months.

1. Booking event for eligible confirmed visit/cycle creates or updates deterministic intent; due time = local previous day 19:00 (or configured rule), expiry = before current service window/date end. For group summary use date+window recipient and current authoritative visit membership. A plan's future reservation is not an eligible visit.
2. Reschedule/cancel updates resource revision, marks old intent cancelled/superseded, updates grouped replacement. Use conditional version checks. A race cannot recall a push already accepted by provider; send factual schedule change if still authorized.
3. Scheduler queries due shards with bounded batches, obtains conditional lease, writes dispatch outbox transactionally and advances checkpoint; retries/leases recover after crash. Offsets/cross-midnight handled using timezone-aware library. Test a DST timezone even though Kochi currently has no DST.
4. At send, recheck owner state; no reminder if already started/completed, skipped/cancelled, unpaid, ineligible, assignment changed, preference changed, campaign cancelled, or staff already answered. Unknown window time uses date-only. Recheck eligibility for recurring reminder every run, not once at schedule creation.
5. Daily next-day workload/digests derive from owner summary APIs or scoped event projection backed by reconciliation; avoid per-user N+1 calls. Generate only where work/action exists. Group pending staffing by vendor/day/window; availability request only active staff with expected assignment, unless product explicitly chooses all active staff.
6. Handle late events, reminders created after cutoff, overdue retries, job failures and backlog catch-up with bounded grace; never blast stale reminders. Separate receipt polling cadence from due notification dispatch.

## 9. Proposed API contracts

All paths are proposals under actual service stage/base conventions. Authenticate via existing custom authorizer; derive userId, role, app scope, active vendor membership from validated identity/session and server membership lookup, never trust recipient ids in mobile request. Require app identity allowlist and session binding. Use existing typed error envelope, validation, cursor, OpenAPI generator, CORS and idempotency conventions. Document 400 invalid input, 401 auth, 403 scope, 404 inaccessible/not found per existing policy, 409 version/idempotency conflict, 429 rate limit, 5xx transient. Return no raw token.

| Method/path | Request / response |
|---|---|
| PUT /notifications/devices/{installationId} | {appId, platform, expoPushToken?, permissionStatus, expoProjectId, appVersion, locale?}; bind current auth/session, return installationId, tokenGeneration, status. Idempotent upsert; token validated against app/project policy. |
| DELETE /notifications/devices/{installationId} | Current owner/session only; revoke; 204 repeat-safe. Server logout/session revocation also revokes even if mobile call fails. |
| GET /notifications/me?category=&unread=&limit=&nextToken= | Scoped inbox items + opaque nextToken; validated filters, bounded limit. |
| GET /notifications/me/unread-count | {count, asOf/version}; strong count or documented bounded staleness. |
| PATCH /notifications/me/{notificationId}/read | Idempotent mark read, return readAt/count or invalidate query. |
| POST /notifications/me/read-all | Snapshot cutoff/version semantics; return affected scope and count. |
| GET/PATCH /notifications/me/preferences | Category overrides only, reflect canonical User operational preference and marketing consent, delegate updates to owner rather than competing copy. |
| POST /notifications/me/{notificationId}/opened | Optional safe idempotent analytics; no business state change. |
| GET /admin/notifications/templates ; POST ; PATCH /{id} ; POST /{id}/publish | Locale/version CRUD, validation, preview, optimistic publish, audit. |
| GET /admin/notifications/rules ; PATCH /{ruleCode} | Enable, timing, threshold, quiet-hour policy, limits, version; cannot invent arbitrary code/routes. |
| POST /admin/notifications/campaigns | Draft title/template, audience segment, schedule/timezone, purpose. |
| POST /admin/notifications/campaigns/{id}/preview | Count (as-of), exclusions, sample safe content; no live send. |
| POST /admin/notifications/campaigns/{id}/test | Approved allowlisted test recipient(s), labelled test, distinct from campaign. |
| POST /admin/notifications/campaigns/{id}/approve ; /send ; /cancel | RBAC workflow, Idempotency-Key, optimistic state, no dispatch before approval. Cancel stops unsent work; cannot recall accepted pushes. |
| GET /admin/notifications/campaigns ; GET /{id} | Campaign status/progress and safe counts. |
| GET /admin/notifications/delivery-history | Scoped filter/status/cursor, no raw token or private message data. |
| POST /admin/notifications/delivery-history/{id}/retry | Privileged, audited, only eligible failure; obey original TTL/dedup/consent. |

Inbox model (proposed):
```ts
type Notification = {
  notificationId: string;
  ruleCode: string;
  category: string;
  priority: 'CRITICAL'|'HIGH'|'NORMAL'|'LOW'|'PROMOTIONAL';
  title: string; body: string; locale: string; templateVersion: number;
  createdAt: string; readAt?: string; expiresAt: string;
  actionRequired: boolean;
  target: { routeKey: string; resourceId?: string; secondaryId?: string };
  state: 'ACTIVE'|'RESOLVED'|'SUPERSEDED';
};
```
actionRequired reflects authoritative unresolved task; GET/list or event projection must update state. A notification read/open, dismissal or push delivery does not acknowledge a domain task. API responses do not imply device delivery.

## 10. Expo integration and device lifecycle

Use expo-notifications with installed SDK-compatible config and dev/production native builds; verify version-specific APIs and permissions. Separate app identifiers/EAS project IDs, credentials and Expo access tokens for Customer vs Partner and stage (no cross-project batching). FCM v1 and APNs setup via approved credential management; AWS Secrets Manager/SSM SecureString based on existing standards; no credentials in app, Git or logs. Use server-side provider adapter and fake provider for tests. Do not use client-side direct send.

- Secure local random installationId (not hardware fingerprint), persist per app installation; bind authenticated session and user/app/scope server-side. Prompt contextual permission after onboarding/sign-in, not indiscriminately; register even if permission denied (without token if appropriate); re-read permission on foreground and settings return. Request Expo token with correct configured projectId; handle failures, network offline retry, token rotation listener/full refresh and reinstall. Register after auth; do not block login.
- App logout unregister before clearing session where feasible; Identity authoritative revocation outbox/session event is mandatory safety net. Shared-device login atomically transfers token ownership and revokes stale owner mappings; clear local inbox cache, badge and delivered notifications where supported. Recheck token generation/current association at worker send; acknowledge queued/provider-accepted old notifications cannot always be revoked. Lock-screen payload minimized to mitigate race. Account switch, role switch and vendor removal revalidate scope.
- Provider interface: sendBatch(messages) -> tickets; getReceipts(ticketIds) -> receipts; classify transient, permanent, invalid device, config failure; enforce provider project/batch/rate limits per official docs/current SDK. Rate limit concurrency across workers, not just single invocation. Treat tickets as accepted by Expo, receipts as provider handoff outcome, not delivered/read. Poll receipts around 15 min, bounded retry before receipt lifetime, mark unknown on expiry. DeviceNotRegistered disables matching token generation only; do not deactivate a newer token after stale receipt. InvalidCredentials alert and pause affected app/project lane; 429/5xx retry with jitter; bad payload terminal/quarantine.
- Track per-device result and per-notification aggregate; at least one provider-accepted device is not guaranteed user delivery. Inbox persists regardless of token/provider failure. Avoid duplicating local notifications when native OS already presents push. Respect foreground handler choices, Android channels by role/category (transactional/marketing/operations), platform-specific permission/capabilities and badge reconciliation.
- Push payload is minimal: notificationId, allowlisted route key, opaque entity id(s) if safe, app/route schema version; generic text suitable for lock screen. No access tokens, arbitrary URLs, customer PII, full visit detail, financial values or internal notes. Fetch full detail only after authorization. TTL not past business expiry.
- Notification actions (availability YES/NO) are optional after real-device validation for foreground/background auth, expiry and replay. Default MVP deep links to confirmation screen. If enabled, invoke existing authoritative authenticated Vendor availability API with idempotency and stale-response protection, show failure state, never accept action payload as authorization. Do not silently mutate via expired token.

## 11. Mobile application implementation

Keep Carish charcoal/silver theme, 4px component corners, existing theme tokens, accessibility and existing navigation. Use feature module/shared notification hooks where repos allow; avoid duplicate customer/partner registration code. RTK Query endpoint injection/services and generated types; auth lifecycle establishes scope; reset user-specific API slices/cache on account switch. Fetch unread on app focus/auth transition, invalidate tags on read/open and foreground push. Persist minimal scope-safe cache offline if allowed by existing security policy; show cached state and refresh. Both apps support notification centre, bell count, pull-to-refresh, pagination, filter by category, unread styling, mark-all, actionable/resolved state, loading/error/empty/offline/access denied state, preferences, OS settings link, localization and screen reader labels.

| App | Categories | Deep link keys (logical, map to actual navigation) |
|---|---|---|
| Customer | All, Washes, Subscriptions, Payments, Support, Offers | CUSTOMER_VISIT(visitId, planId), CUSTOMER_UPCOMING, CUSTOMER_PLAN(planId), CUSTOMER_PAYMENT(planId/paymentId), CUSTOMER_SUPPORT(ticketId), CUSTOMER_PACKAGES(packageId) |
| Manager | All, Action required, Operations, Proposals, Workforce, Capacity, Business | MANAGER_PROPOSAL(proposalId), MANAGER_WORK(date/community/window), MANAGER_WORKFORCE(date/crewId), MANAGER_CREW(crewId), MANAGER_CAPACITY(community/window/date), MANAGER_ISSUE(issueId), MANAGER_COMMITMENT(commitmentId), MANAGER_SETTLEMENT(statementId) |
| Crew | All, Availability, Work, Issues | STAFF_AVAILABILITY(localDate), STAFF_WORK(localDate), STAFF_VISIT(visitId), STAFF_ISSUE(issueId) |

Deep-link controller: handle cold start, warm app/background notification response, foreground tap, signed-out login and role/app mismatch; queue pending route until navigator and auth ready, process once per notificationId/response identity; validate schema/version/route allowlist, clear pending route on account switch, fetch resource under current auth, navigate only if authorized, safe fallback to inbox or role home if deleted/stale. Never use push-supplied direct URL/role as authority. Do not blindly navigate from foreground receipt; show in-app banner unless already on related screen. Test actual navigation codes and IDs from repo, not invented screen routes.

## 12. Admin portal

Create Communications module (role-gated React/MUI/RTK Query): overview metrics, templates and localization preview, rules with safe configurable timing/caps, delivery history/failed attempts, and community announcements/campaigns. Use existing table/filter/pagination patterns, 4px radius, responsive design, permission-based navigation, confirmation and audit.

- MVP: transactional overview, delivery troubleshooting, basic templates/rules, test send only, targeted operational announcements if authorized. Broader marketing campaign scheduling, approvals and segmentation P1.
- Audience options: current community memberships, active subscribers, eligible non-subscribers, package subscribers, vehicle category if legally/product approved, all eligible managers, vendor/crew or individual user. Resolve via owner APIs/read models with pagination and consent, not raw device tokens or direct unrestricted queries. Dedup users by scope; role/app selection mandatory. Preview exact definition and estimated count/as-of time; approval locks segment/template version; use explicit snapshot or defined dynamic audience evaluation with dispatch-time eligibility; document semantics.
- Campaign state DRAFT -> PENDING_APPROVAL -> APPROVED -> SCHEDULED/SENDING -> COMPLETED/PARTIAL/FAILED/CANCELLED. Test send distinct; maker/checker for broad campaigns, rate limiting/caps, confirmation count, RBAC permissions (communications.read/manage, campaign.approve/send, delivery.retry), audit actor/reason/time, no self-approval for bulk where configured. Cancellation blocks new dispatch, cannot recall already accepted messages. No arbitrary routes or raw payload editing.
- Display eligible, suppressed, queued, provider accepted, provider handed off, failed, unknown and opened distinct; no claim of confirmed device delivery. Export only approved redacted data. Admin must not accidentally target PROD from lower stage.

## 13. Security, reliability, privacy, monitoring and cost

- Enforce authenticated subject, active membership and permission on every API/read/dispatch; scope cache keys and cursors; role changes invalidate projections. Sender service principal and bus permissions restricted. Rate limit device registration, read/write endpoints and campaigns. Reject invalid locale/timezone, payload length, unknown app and unsupported route/action. Encrypt at rest/in transit; sensitive token encrypted or protected via approved KMS/storage policy; token hash for uniqueness; redact PII/token in logs and DLQs. Do not trust forwarded identity without signed/authorized service calls. Test IDOR, tenant isolation, replay and malicious payload.
- Apply retention/erasure/account deletion to inbox, device links, consent and logs per agreed policy. Critical push neither bypasses OS permissions nor overrides app opt-out. Marketing explicit opt-in plus proof/withdrawal. No SMS/WhatsApp fallback in MVP; design adapter only.
- CloudWatch structured logs with eventId, correlationId, ruleCode, notificationId, hashed/safe identifiers, stage, error category, duration. Metrics: committed-source-event lag, ingress age/depth, outbox age, due intent lag, logical created/suppressed/duplicate, per-lane push acceptance, receipt handoff/invalid-device/unknown, retry rate, DLQ depth, throttle/config failure, scheduler/checkpoint health, inbox latency, unread drift, campaign backlog and open rate. Low-cardinality metric dimensions by stage/app/rule/lane; no user IDs in metrics. Alarms for stuck outbox/queue, DLQ >0, schedule lag, credential failure, high error and receipt polling stall; runbook with pause/resume/recovery/authorized redrive. Dashboards separate customer and partner; tracing across source and dispatch.
- Proposed SLO: p95 eligible real-time events submitted within 10 seconds from durable source event under healthy dependencies; timed reminders within 2 minutes of due; inbox API p95 target <500ms under agreed test workload; notification API backend target 99.9%; actual device delivery is best effort. Document provider outage exclusion and measurement coverage, no fabricated benchmarks.
- Capacity design initially target 100k registered users, validate workload assumptions (active, visits/day, devices/user, peak next-day burst, languages, campaigns). Estimate DynamoDB writes: inbox+dedup+counter+outbox plus per-device attempt(s); quantify read cost, queue and Lambda cost, fanout throttling, hot partition risk. Test e.g. 10k due reminders burst, mixed transactional/marketing traffic and 100k simulated inbox/device records with agreed environment budget, no real push. Tune concurrency, shard count, receipt batching and retention based on load tests, not guesses.
- Infrastructure: independent roles, queue policies and DLQs, KMS/secret permissions restricted by environment, log retention, alarms, feature flags and circuit breakers, credential rotation procedure, no public notification-send API. Check Serverless packaging/CloudFormation limits and deploy rollback plan.

## 14. Migration, compatibility and phases

**Phase 0 — discovery/ADR:** inventory current code/spec differences, actual auth context, event platform/outbox, current recurring paid-cycle states, Capacity V2 source, staff availability owner, existing communication functionality, app build IDs and routes. Produce traceable gap matrix, event registry, storage/access pattern ADR, API ownership decisions, estimate and rollout/test plan. Identify pre-existing test failures. Product approval needed for changed business semantics, marketing consent, localization, retention and launch gaps.

**Phase 1 — backend foundation:** scaffolding/reuse service, IAM/table/indexes, repository, device endpoints, inbox/count/read APIs, User preferences adapter, config/template registry, fake provider, outbox/queues/leases, receipts, scheduler tick, logs and alarms. OpenAPI/Postman updates and contract tests. No live delivery until safe.

**Phase 2 — customer transactional:** Booking integration with canonical transitions, scheduling and paid eligibility, grouping, reschedule/cancel, activation/payment merge, customer app notification UI + permission/token lifecycle + deep links. Verify in DEV with data created directly through portal/app using authorized test accounts; no need to seed production business data. Add actual renewal/refund/cancellation events only from owner implementation. Document launch blockers.

**Phase 3 — partner operations:** Vendor/Booking/Availability integration, proposal, commitment, issue, daily workload and staff assignment; availability owner gap then reminders; automatic allocation and capacity-shortage grouping using Capacity V2. Manager and Crew UIs, role security, event/summary reconciliation. Validate two communities and concurrent distinct crews, no exposure to unassigned crew.

**Phase 4 — admin communications:** role-gated overview, rule/template edit/version, delivery diagnostics and controlled announcements; then approval workflow/segmentation/campaign scheduling. Validate with allowlisted users and test send. Do not conflate reading notice with operational acknowledgement.

**Phase 5 — rollout and enhancement:** shadow ingest decisions without push/campaign and without retroactive inbox spam; per-stage/app/role/rule/community allowlists, canary Kochi one community, gradual enablement after smoke tests and business signoff. English/Malayalam copy review, monitor missed washes and staffing confirmations, then additional P1/P2, new channels behind abstraction.

Compatibility:
- Additive DB schema/events/APIs; legacy consumers tolerate new fields. Dual event versions only while required, semantic dedup across old/new emitters. No retroactive start/completion/activation push from backfill.
- Only create future valid scheduled intents from existing paid eligible visits in migration, bounded batches with checkpoint/dry run, compare totals; cap horizon by actual source semantics. Never turn reserved six-month inventory into paid visits. No automatic opt-in from legacy operational defaults. Existing installs without tokens still have inbox; old app versions ignore new push route/schema safely; minimum supported version flag for actionable routes if needed.
- Backfill with explicit migration marker, audit mode and no delivery by default. Rollback disable send/rules/campaign, preserve inbox and outbox, pause provider workers with controlled retry expiration, retain existing business functions. Do not destructively remove indexes/tables on rollback. Ensure no notification outage blocks checkout/visit/assignment.

## 15. Acceptance tests and release gates

Implement unit tests for rule evaluation, schema, preferences, consent, rendering, dedup keys, scheduling, expiry, recipient selection, cap/grouping, state transitions, route parser; integration using DynamoDB Local or existing equivalent (real conditional writes and transactions, not just mocks), SQS/EventBridge test adapters or existing local infra, fake Expo tickets/receipts, authorizer fixtures, contract/schema tests, API/UI and Expo real-device smoke tests. Use existing jest/Nx conventions, TypeScript strict, lint and build. No live bulk send. Matrix below must be automated where practical, with manual real-device evidence clearly identified.

| ID | Scenario | Required result |
|---|---|---|
| T01 | Successful verified payment + activation; producer retries | One logical activation confirmation; no duplicate payment push. |
| T02 | Payment succeeds but plan activation pending | No false activated notification; final committed activation triggers once. |
| T03 | PARTIAL vs COMPLETE schedule confirmation | Only confirmed subset/accurate summary; no false full-ready. |
| T04 | Materialize rolling visits / reserve six months, unpaid future cycles | No per-row/reservation push or unpaid reminders. |
| T05 | Confirmed paid tomorrow wash | Correct local date/window, due time, customer scope, no exact ETA. |
| T06 | Multiple cars tomorrow; one cancels | Grouped reminder recalculated, cancelled car absent, no empty reminder. |
| T07 | Reschedule or cancel before send, including racing worker | Old intent suppressed via revision check, new intent as applicable; document already-accepted push limitation. |
| T08 | Start/complete via both legacy plan and staff routes | One canonical event/notification per transition; entitlement unaffected. |
| T09 | Out-of-order start after completion; late stale events | No obsolete push. |
| T10 | Completion blocked by open issue or failed checklist | No completion notification until durable successful transition. |
| T11 | Missed/blocked/access issue | Correct authorized customer/manager/crew receives safe copy according to rule; never consumes entitlement. |
| T12 | Renewal due and paid cycle succeeds/fails/expires/cancels | Correct event/recipient; no reminders for ineligible future visits. Gated if domain gap. |
| T13 | Proposal DRAFT -> SENT, revise, accept, expire | Notify on actionable transition and deadlines only; old revision suppressed. |
| T14 | Commitment accepted; overlap/capacity conflict | Correct manager; no notification for failed uncommitted transaction except explicit recorded exception. |
| T15 | 20 new auto-allocations | Grouped manager update; correct scope and crew minutes, no 20 routine pushes. |
| T16 | 80%/95% crossing and recovery/recross; actual shortage | Hysteresis/cooldown, correct thresholds and high-priority alert; ops as applicable. |
| T17 | Two vendors/community/windows, different crews overlapping | Crew/manager recipients only their authorized assignment; no cross-vendor leakage. |
| T18 | Staff availability request, yes/no, already answered | Idempotent owner response; reminder suppressed after answer; NO/pending alerts correct manager. |
| T19 | Crew removal and account role switch before dispatch | No unauthorized future detail/push; old inbox no longer accessible. |
| T20 | Manager daily and crew workload summary | Correct counts scoped to date/window/active assignment; no empty/no-work push unless configured. |
| T21 | Cross-midnight, timezone change, unknown window time and DST | Correct local business date and UTC; no invented start time; no duplicate due-time execution. |
| T22 | Operational push preference disabled / OS denial | Operational inbox still exists; no push; settings state accurate. |
| T23 | Marketing opt-out/withdrawal after preview, caps/quiet hours | No unconsented marketing dispatch or inbox; limits enforced concurrently. |
| T24 | Multiple devices, simultaneous token rotate and stale receipt | One logical inbox, per-device delivery, stale invalid receipt does not revoke fresh token. |
| T25 | Shared device A logs out/B logs in; server session revoke/offline logout | A association revoked, B receives only B data; no account cache leak. |
| T26 | Push foreground, background, killed app, unauthenticated tap, stale resource | Correct allowed route after auth, graceful fallback, no duplicate navigation. |
| T27 | Notification read/read-all raced with inserts/multiple devices/expiry | Exact logical read state/count after reconciliation; no negative/incorrect decrement. |
| T28 | Read exception notification | Issue remains actionable until actual domain resolution. |
| T29 | Failure between business commit and publish; outbox relay crash | Reconciliation republishes safely without lost logical notification. |
| T30 | Lambda crash between inbox write and queue enqueue | Durable dispatch outbox recovers once logically. |
| T31 | SQS duplicate, partial batch, poison message, replay | No duplicate inbox, valid messages proceed, DLQ and guarded replay. |
| T32 | Expo 429/5xx, malformed payload, bad credentials, invalid device | Correct retry/terminal classifications, bounded lanes, alarms, inbox intact. |
| T33 | Expo accepted ticket, receipt success/error/missing; ambiguous send timeout | Accurate statuses; no delivered/read claim; retry policy documented and bounded. |
| T34 | Scheduler downtime, GSI lag, lease expiry, missed bucket | Checkpoint reconciliation finds due work, stale work skipped, no lost intents. |
| T35 | English/Malayalam, missing locale, placeholder mismatch/long text | Reviewed locale copy or fallback; strict validated variables, legible UI. |
| T36 | Admin scope, segment count, test, approvals, campaign cancellation | Only authorized dispatch, current consent verified, audit, no recall claim. |
| T37 | Malicious deep link, cross-role IDOR, forged event/app/token scope | Rejected or safe fallback, no data leak. |
| T38 | DEV event with PROD app credentials or token | Rejected; no PROD delivery. |
| T39 | Feature flags off/shadow/backfill and rollback | No historical spam/lost business transactions; disable push independently. |
| T40 | Load 10k due intents + transactional start/complete under campaign pressure | No starvation, behavior meets measured SLO or document bottleneck and remediation. |
| T41 | Notification provider unavailable during checkout/visit completion | Business succeeds independently; inbox/retry as designed. |
| T42 | Settlement paid/held, staff issue action/resolved | Only appropriate manager/crew, accurate status; no payout execution claim. |
| T43 | Delete account, retention expiry and consent withdrawal | No new delivery; policy-compliant erasure/TTL and safe metrics. |
| T44 | All source event versions and all enabled rule/template mappings | Contract tests pass, no unsupported states or duplicate legacy events. |
| T45 | Customer/partner Android and iOS physical-device build tests | Correct app identity, permission, token, actual notification open behavior and receipt diagnostics; no reliance solely on Expo Go. |

### Definition of done

- Current-state evidence, ADR, gap decisions, owned event schema, API contracts/OpenAPI, Postman collection, event-to-rule-to-screen traceability, migration and security review recorded in repo docs.
- Code implements enabled production rules end to end, no dummy data as fallback; explicit disabled/gap flags and honest UI state for unsupported features.
- All new tests pass; report baseline/regression results, typecheck/lint/build/package results by affected app/service, real-device smoke evidence and actual performance measurements. Include commands and output summary, not fabricated results.
- Infrastructure plan/packaging reviewed, secrets/permissions verified, rollout flags and DEV/stg smoke tests complete before requesting PROD approval.
- Deliver final handover: changed files, services, routes, migrations, events, config, user-visible behavior, operational dashboard/runbook, known limitations, unresolved product/backend dependencies, rollback and sign-off checklist.

## 16. Reference material for implementation agent

Primary evidence: project OpenAPI, Postman and prototypes listed in Section 2; actual code and deployed contracts take precedence over stale exports after verification. Official documentation to check against installed SDK and infrastructure versions:
- Expo Push setup: https://docs.expo.dev/push-notifications/push-notifications-setup/
- Expo Push submission, tickets and receipts: https://docs.expo.dev/push-notifications/sending-notifications/
- AWS SQS partial batch handling guidance: https://docs.aws.amazon.com/prescriptive-guidance/latest/lambda-event-filtering-partial-batch-responses-for-sqs/benefits-partial-batch-responses.html
- Verify current EventBridge Scheduler, DynamoDB transaction/TTL, IAM and Lambda/SQS configuration in official AWS documentation while implementing.

**Start now with Phase 0.** Present concise findings, exact code paths, discrepancies and implementation plan before substantial cross-service changes. Proceed in safe phased increments using existing domain boundaries. Do not wait for a separate prompt for every non-destructive implementation step; pause only for material product decisions, unavailable repositories/credentials or explicit approval gates. Do not deploy, commit, or send real customer notifications without authorization.
