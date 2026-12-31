# Carish push notifications — implementation plan

Phase 0 documents:

- [Evidence matrix](./phase-0-evidence-matrix.md)
- [ADR-001](./adr-001-notification-service.md)

Feature flags default OFF. No deploy, commit, credential change, or live send without explicit authorization.

## Launch candidate versus current blockers

Customer first 12 rows from the spec:

| Rule | Readiness | Blocker |
|---|---|---|
| CUS-07 subscription activated | Event exists | No notification consumer; copy must hide `vendorId`. |
| CUS-08 schedule confirmed | HTTP `confirm-schedules` exists, including `PARTIAL` | No confirmation event; grouping required. |
| CUS-19 tomorrow wash | Schedule HTTP exists | No scheduler, no visit eligibility projection, reminders must ignore unpaid/reserved rows. |
| CUS-22 visit started | Canonical `applyStart` exists | No event. |
| CUS-23 visit completed | Canonical `applyComplete` consumes entitlement | No event; blocked completion must not notify. |
| CUS-25 visit rescheduled | HTTP exists | No event. Do not use `CustomerPlan.ScheduleChanged`. |
| CUS-26 visit cancelled | HTTP exists | No event. |
| CUS-27 access issue | Issue APIs exist | No issue events. |
| CUS-09 renewal due | Renewal records and lead days exist | No renewal-due event verified. |
| CUS-11 subscription renewed | Renewal payment path exists | No paid-cycle event. |
| CUS-12/33 payment failure | Payment records exist | No failure event. |
| CUS-14 subscription cancelled | `CustomerPlan.Cancelled` exists | No consumer. |

Additional P0 items (serviceable community, expiry, delay, refunds, support) remain tracked, not silently dropped.

Manager/crew P0 similarly depend on proposal, assignment, issue, settlement, and availability events or summary APIs. Staff availability HTTP already exists on availability-service.

## Phase 1 — backend foundation (this repo)

Status: built and tested locally, not deployed. See [Phase 1 backend](./phase-1-backend.md).

1. Scaffold `apps/notification-service` with the same Serverless/Nx/authorizer pattern as user-service or booking-service.
2. DynamoDB table, GSIs, repositories, conditional writes, TTL.
3. Authenticated device upsert/revoke, inbox list/get, unread count, mark read, read-all.
4. User preferences adapter (service-to-service or documented User GET).
5. Rule/template registry with English first; Malayalam copy behind reviewed templates.
6. Fake Expo provider, ingress queue, dispatch outbox, receipt poller, scheduler tick, logs/alarms.
7. OpenAPI + Postman. Flags OFF. No live Expo send.

Session binding: authorizer currently lacks `sessionId`. Phase 1 device APIs bind `userId` + allowlisted `appId` + server-issued installation. Logout revoke needs an Identity session event in the same increment or immediately after.

## Phase 2 — customer transactional

Owner booking outbox events for visit start/complete/miss/reschedule/cancel and schedule confirmation. Notification consumer for `CustomerPlan.Activated` and `CustomerPlan.Cancelled`. Customer app: real inbox, bell count, permission/token lifecycle, deep links to actual `CustomerRoute` names. Verify in DEV with authorized test accounts only.

## Phase 3 — partner operations

Proposal/commitment/issue/settlement events or projections. Availability declaration events and reminders. Manager and crew UIs scoped by membership. Capacity shortfall grouping from crew-minute events. No per-wash manager spam.

## Phase 4 — admin communications

carish-admin Communications module: overview, templates/rules, delivery history, allowlisted test send. Broad campaigns later.

## Phase 5 — rollout

Shadow ingest, allowlists, one Kochi community, English copy review, then Malayalam after fluent review.

## Product decisions required before some P0 rules

1. Marketing consent owner and default-off storage on user-service.
2. Partner/staff operational preference writes (customer profile requirement).
3. Support reply/resolve API before CUS-SUP.
4. Whether renewal reminder copy may go out while `PLAN_RENEWALS_ENABLED` and Capacity V2 remain environment-gated.
5. Malayalam launch versus English-only pilot.
6. iOS bundle identifiers for both Expo apps.
7. Retention period for inbox/attempts versus privacy policy.

## Next non-destructive step

Phase 2: add booking visit outbox events for transitions that already exist in source (`applyStart`, `applyComplete`, `applyMiss`), then the customer rules that use them. Flags stay OFF.
