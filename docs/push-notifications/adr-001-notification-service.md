# ADR-001: Dedicated notification-service for Carish push and inbox

**Status:** Proposed  
**Date:** 29 December 2026  
**Context:** Phase 0 of the Carish push-notification specification.

## Decision

Create `apps/notification-service` in `beauty-on-wheels-apis`. Do not extend `email-service` or `whatsapp-channel-service` into an inbox/push platform.

Reuse:

- Platform authorizer and `@api-hub/middleware` envelopes.
- `@api-hub/event-platform` `BaseEvent`, `publishEvent`, SQS handlers, DLQ helpers.
- Existing vendor EventBridge bus export `nv${stage}-bw-vendor-event-bus-name`.
- User-service operational preferences as the canonical `push` / language / timezone settings.
- Availability-service staff day declarations as the canonical crew availability source.
- Booking visit execution methods `applyStart` / `applyComplete` / `applyMiss` as the single place to emit visit lifecycle events.

## Why not reuse email or WhatsApp

Email-service owns SES templates, an email delivery table, and a small set of email event consumers. It has no user inbox, device registry, locale push templates, scheduler intents, or Expo adapter. WhatsApp-service owns Meta webhooks and channel consent. Spec MVP excludes SMS/WhatsApp fallback. Folding push into either service would mix channel delivery with inbox, campaigns, and multi-app device lifecycle.

## Ownership

| Concern | Owner |
|---|---|
| Rules, locale templates, inbox, installations, timed intents, dispatch, receipts, campaigns, communications audit | notification-service |
| Operational channel settings, language, timezone | user-service |
| Marketing consent | user-service, after product approval. WhatsApp marketing consent stays on the WhatsApp channel until a single consent owner is approved. |
| Auth/session revocation | identity-v1-service |
| Visit/payment/issue/plan transitions | booking-service |
| Proposals, commitments, settlements, staff membership | vendor-service |
| Staff day availability, capacity shortfall, utilization truth | availability-service |
| Package saleability | service-catalog-service |
| Community membership | user-service |

Notification-service never writes booking, vendor, availability, or user tables. Recipient and eligibility rechecks use owner APIs or owned projections fed by events.

## Region and naming

Domain services and this repo’s deploy scripts use `ap-south-1`. Notification-service will default to `ap-south-1` and the existing `resourcePrefix` `nv${stage}-bw`. Email and WhatsApp default `us-east-1`; that split is a known operational risk and is not copied.

Table name proposal: `notification-table-{stage}` with on-demand billing, PITR, encryption, TTL, and camelCase attributes. PK/SK prefixes stay UPPER (`USER#`, `INSTALL#`, `DEDUP#`). Enum values follow the workspace camelCase wire rule (`active`, `inProgress`) except where an owner event already uses booking’s SCREAMING_SNAKE visit statuses inside the event payload.

## Event contract

Adopt `BaseEvent`. New owner events use `eventType` names such as `PackageVisit.Started` and `eventVersion` `1.0.0`, registered in `libs/event-platform`. Spec names such as `visit.started` are catalogue mappings, not new envelope fields.

Visit start/complete/miss events are written in the same DynamoDB transaction as the visit status change, then published from the existing booking stream publisher (or a sibling outbox publisher). Staff and plan HTTP routes already share `applyStart` / `applyComplete` / `applyMiss`, so one outbox covers T08.

## Flags

All ingest, scheduler, and push flags default OFF. Shadow ingest may record decisions without inbox spam or provider send. Rollback disables push first and preserves inbox/outbox data.

## Consequences

- Phase 1 is a new Nx app, OpenAPI, and Postman collection.
- Owner services need additive outbox events before most P0 rules can fire.
- Partner preference writes need a user-service decision: PUT currently requires a customer profile.
- iOS bundle identifiers and Expo push credentials are prerequisites for real delivery, not for inbox APIs.
