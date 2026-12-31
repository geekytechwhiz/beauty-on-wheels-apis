# Phase 1: backend foundation

> Later work replaced the rule codes CUS-07 and CUS-14 with C01 and C12, added the other 28 rules and the real Expo provider. See [business-notifications-report.md](./business-notifications-report.md).

Status: built and tested locally. Not deployed, not committed. Every flag defaults to OFF and the only push provider wired in is a fake one, so nothing can reach a real device.

## What exists

`apps/notification-service` owns one DynamoDB table, two SQS queues (each with a dead-letter queue), six HTTP routes and four workers. The contract is in `openapi.json` and `postman.json` in that folder.

| Route | Purpose |
|---|---|
| `PUT /notifications/devices/{installationId}` | Register or refresh a device |
| `DELETE /notifications/devices/{installationId}?appId=` | Revoke a device, for example at logout |
| `GET /notifications/me?appId=` | List the inbox |
| `GET /notifications/me/unread-count?appId=` | Unread badge |
| `PATCH /notifications/me/{notificationId}/read?appId=` | Mark one read |
| `POST /notifications/me/read-all?appId=` | Mark all read |

| Worker | Trigger | Job |
|---|---|---|
| `ingestSourceEvents` | EventBridge through SQS | Turn owner events into inbox items and pending pushes |
| `relayDuePushes` | Every minute | Queue pushes that are due |
| `dispatchPushes` | SQS | Recheck access, preferences, expiry and quiet hours, then send |
| `pollPushReceipts` | Every 5 minutes | Collect provider receipts and disable dead devices |

Two rules exist: CUS-07 (`CustomerPlan.Activated`) and CUS-14 (`CustomerPlan.Cancelled`). No other rule has been added yet.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `NOTIFICATIONS_INGEST_ENABLED` | `false` | Process owner events |
| `NOTIFICATIONS_SHADOW_MODE` | `false` | Shadow ingest, see ADR-001 |
| `NOTIFICATIONS_PUSH_ENABLED` | `false` | Allow push dispatch |
| `NOTIFICATIONS_SCHEDULER_ENABLED` | `false` | Allow the relay tick |
| `NOTIFICATIONS_ENABLED_RULES` | empty | Allowlist of rule codes |
| `EXPO_PROJECT_IDS_CUSTOMER`, `EXPO_PROJECT_IDS_PARTNER` | empty | Empty means push tokens are refused |
| `USER_BASE_URL`, `VENDOR_BASE_URL`, `INTERNAL_SERVICE_TOKEN` | none | Needed for preference and membership checks, which fail closed |

Shadow mode takes priority over ingest: allowlisted rules are evaluated and rendered, but no inbox item or push is created.

To roll back, turn push off first. Inbox items stay. Pushes that reach dispatch while push is off are closed as suppressed, so they are not sent later when push is turned back on.

## Behaviour that differs from what you might expect

- `appId` is required on every inbox route and on device DELETE. The specification does not show it.
- Only the application `userId` from the authorizer is accepted. A bare Cognito subject gets 401.
- When a dependency is down, clients see HTTP 500 with code `DEPENDENCY_UNAVAILABLE`, because the shared error handler turns every 503 into 500.
- A send whose outcome is unknown is marked `ambiguous` and never resent. A lost push is preferred to a duplicate. Known failures retry up to 6 times.
- user-service changed: `GET /users/{userId}/preferences` now also accepts the internal service principal. Writes are still owner or admin only. Deploy that change before enabling push.

## Verification

All local, on 29 December 2026.

| Check | Result |
|---|---|
| notification-service tests against DynamoDB Local | 103 of 103 passed |
| Same tests without DynamoDB Local | 34 passed, 69 skipped |
| Nx build and lint | Passed, 25 lint warnings |
| `serverless package` | Passed; bundled handlers load and do nothing with flags off |
| user-service tests | 66 of 66 passed |

The DynamoDB tests only run when `CAPACITY_DYNAMODB_LOCAL_ENDPOINT` is set. Without it, a green run covers about a third of the suite.

Not verified: a deployed stack, the live authorizer, real EventBridge delivery, live User or Vendor calls, and Expo.

Failures that are not from this work:

- `event-platform`: 2 failed tests and 3 failed suites, the same as at baseline.
- `vendor-service`: 109 failed tests and 18 failed suites at baseline. Not rerun, because Phase 1 does not change it.
- user-service production build: two unused names in `communities.service.ts`, which this work does not touch.
- `nx sync:check`: missing references in user-service and availability-service. Until synced, Nx refuses to run user-service targets.

## Gaps before a pilot

- Real Expo provider and credentials.
- Rate limiting on the device and inbox routes.
- Logout revocation depends on the app calling DELETE, because Identity emits no session event.
- Visit reminders and other scheduled notifications need visit events from Booking (Phase 2).
- Partner rules, category preferences and erasure for deleted accounts.
