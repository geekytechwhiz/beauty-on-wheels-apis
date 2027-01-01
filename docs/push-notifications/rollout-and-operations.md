# Rollout, monitoring and rollback

For the 30 business notifications. Every step that deploys or changes a setting needs the owner's approval.

## DEV on 1 January 2027: what is live, and the next deploy

Read-only check of the DEV account. The code of all services is deployed, but no business event can reach a phone:

| Finding | Effect |
|---|---|
| The publisher switches of booking, vendor and availability are `false` | Seven real purchases and the washes of 28 to 31 December wrote no event at all |
| Push is off, the scheduler is off and the provider is `fake` | Nothing is sent, and the daily rules do not run |
| `USER_BASE_URL` and `VENDOR_BASE_URL` of notification-service are `http://localhost:4099` | The Partner app cannot register a phone or open its inbox, and managers and crew cannot be found |
| `WHATSAPP_BASE_URL` is `http://localhost:4010/dev` | WhatsApp cannot be reached from DEV |
| DEV sells plans on the legacy capacity engine | C01, C02 and C11 had no event. Added in Booking on 1 January, needs the deploy below |
| review-service | Deployed on 30 December with the corrected event names |

The wrong addresses come from `apps/notification-service/.env`, which holds values for local testing and is also read by a deploy. Values given on the command line win over that file, so the commands below leave it alone. Run each from the service's folder. Real pushes go only to the users in `NOTIFICATIONS_PUSH_AUDIENCE`.

1. `apps/vendor-service`: `CAPACITY_PROPOSAL_EVENTS_ENABLED=true npx serverless deploy --stage dev`
2. `apps/availability-service`: `STAFF_AVAILABILITY_EVENTS_ENABLED=true npx serverless deploy --stage dev`
3. `apps/notification-service`:

   ```bash
   USER_BASE_URL=https://p0s5phckql.execute-api.ap-south-1.amazonaws.com/dev \
   VENDOR_BASE_URL=https://flxnnhk0be.execute-api.ap-south-1.amazonaws.com/dev \
   NOTIFICATIONS_PUSH_ENABLED=true PUSH_PROVIDER=expo NOTIFICATIONS_SCHEDULER_ENABLED=true \
   NOTIFICATIONS_WHATSAPP_ENABLED=false \
   NOTIFICATIONS_ENABLED_RULES=<all rule codes, including C13> \
   NOTIFICATIONS_PUSH_AUDIENCE=<test user ids, comma-separated> \
   npx serverless deploy --stage dev
   ```

4. `apps/booking-service`, last, so that no event is published before someone can receive it: `BOOKING_LIFECYCLE_EVENTS_ENABLED=true PACKAGE_VISIT_EVENTS_ENABLED=true npx serverless deploy --stage dev`

These switches are not stored anywhere. A later deploy without them turns the notifications off again.

### Done on 1 January 2027

All four services were deployed with these settings between 12:01 and 12:05 IST, with three test users in the push audience. Seen afterwards: the manager's emulator, which had failed to register, registered by itself; 40 old pushes of the 31 December test were dropped (28 outside the audience, 12 expired); the daily rules run without an error.

**Reminder test, 12:30 IST.** The times were moved for one test through `NOTIFICATIONS_SCHEDULE` on the `runClockRules` function, and put back at 12:36. Expo accepted every push.

| Rule | Who | Result |
|---|---|---|
| C03 | Customer | Shown on the emulator. Tap opened Visits, where the app already was |
| M04 | Manager | Shown on the emulator. Tap opened Plan Ahead on 2 January |
| S01, S02, S03 | Crew member | Sent to two registered phones, not seen by us |
| M07, M09 | Manager | Ran, nothing to report |
| M05, S04 | Manager, crew | Did not run: the test of 31 December had already used up the run of 1 January |

A rule runs once per date, so the reminders for 2 January do not repeat that evening.

Found while testing:

- The roles of booking-service and availability-service missed `dynamodb:ConditionCheckItem`. Deployed at 12:25. Capacity generation in Availability, which had failed since at least 29 December, now succeeds. Rescheduling a package wash is fixed since about 3 PM, in Booking: `GET /customer-plans/{planId}/visits/{visitId}?include=rescheduleOptions` returns the open days from tomorrow to 45 days ahead, limited to the days the package offers, days without a wash of the same plan and service, and days when a committed crew has room. `POST …/reschedule` then needs only `date`. The Customer app reads these days (local, needs an app build). On the emulator the list loads with live data; no wash has been moved yet. Two customers moving at the same moment can exceed a crew's day by one.
- C13 (a switched plan is ready to pay for) is deployed. Booking stores a notice with the switch request and `recoverPlanCheckouts` publishes `CustomerPlan.SwitchPaymentDue` once, when payment opens. Not yet seen on a phone.
- The Customer app had no address for the Availability service, so the reschedule dates never loaded. Fixed locally, needs an app build.
- Customer pushes use Firebase's fallback channel, because `app.json` named none. Fixed locally, needs an app build.
- The manager's summary said "Washes: 1 (Morning 0, Night 0, Weekend 0)" when a vendor uses its own windows. It now gives only the total. Deployed at about 1:35 PM on 1 January.

The table below is the state of 30 December.

## Before the first DEV deploy

| Setting | State on DEV, checked 30 December 2026 | Needed |
|---|---|---|
| `USER_BASE_URL` | Empty | user-service base URL. Without it, preferences cannot be read and pushes wait, then expire |
| `VENDOR_BASE_URL` | Empty | vendor-service base URL. Without it, no manager or crew member can open the inbox or be found |
| `EXPO_PROJECT_IDS_PARTNER` | Empty | The ID of a real Expo project for the partner app. The ID now in the partner `app.json` (`6556554e-…`) does not exist on Expo according to the mobile work of 30 December, so do not use it |
| `EXPO_PROJECT_IDS_CUSTOMER` | Set, from SSM | Nothing |
| `INTERNAL_SERVICE_TOKEN` | Shared config | Same value in notification, vendor and user services |
| `EXPO_ACCESS_TOKEN_CUSTOMER`, `EXPO_ACCESS_TOKEN_PARTNER` | Not set | Only if enhanced push security is switched on in Expo. Keep them out of Git |

Two business flows must also work before their rules can be proven end to end:

- **Staff visit lists and crew assignment** on DEV depended on routes removed in commit `55e79220`. This affects S03 to S07 and the manager screens.
- **Razorpay checkout** in the customer app affects C01, C02, C10 and C11.

## Switches

All default to off. They are environment variables, so each change needs a deploy of that service.

| Service | Switch | Effect |
|---|---|---|
| booking | `BOOKING_LIFECYCLE_EVENTS_ENABLED` | Publishes start, reschedule, cancel, crew change, issue, renewal and payment events |
| booking | `PACKAGE_VISIT_EVENTS_ENABLED` | Publishes `PackageVisit.Completed`, which review-service also uses |
| vendor | `CAPACITY_PROPOSAL_EVENTS_ENABLED` | Publishes proposal sent and closed |
| availability | `STAFF_AVAILABILITY_EVENTS_ENABLED` | Publishes staff availability changes |
| notification | `NOTIFICATIONS_ENABLED_RULES` | Allowlist, for example `C01,C04,C05`. Empty means none |
| notification | `NOTIFICATIONS_SHADOW_MODE` | Evaluates rules and logs the decision, writes nothing. Wins over ingest |
| notification | `NOTIFICATIONS_INGEST_ENABLED` | Writes inbox items |
| notification | `NOTIFICATIONS_SCHEDULER_ENABLED` | Lets the relay and other timers work |
| notification | `NOTIFICATIONS_CLOCK_RULES_ENABLED` | Daily summaries and reminders. Needs the scheduler switch and ingest or shadow mode |
| notification | `NOTIFICATIONS_PUSH_ENABLED` | Lets pushes be dispatched |
| notification | `PUSH_PROVIDER` | `fake` (default) or `expo` |
| notification | `NOTIFICATIONS_PUSH_AUDIENCE` | User IDs allowed to receive a real push, or `all`. Empty means nobody |
| notification | `NOTIFICATIONS_SCHEDULE` | Send times that differ from the defaults, for example `C03=18:30,M05=06:00` |

## Deployment order

1. **review-service.** It is on DEV with a fault that published `QualityCase.Opened` under the name `QualityCase.ReportAdded`, and `Review.Submitted` as `Review.Revised`. The fix is in the shared event library. M10 cannot work for quality cases until it is redeployed.
2. **user-service** (internal read of preferences), then **vendor**, **availability** and **booking**, all with their new switches off. Behaviour does not change.
3. **notification-service** with every switch off, and the base URLs set. It calls two functions by name (`getVisitAgenda` in booking, `getVendorStaffAvailability` in availability), so it goes after them.
4. **Mobile builds.** The customer app needs only a new bundle. The partner app needs a new native build with `expo-notifications` and Firebase.

## Switching on

Go one step at a time, and only continue when the step before looks right in the logs.

1. **Shadow.** Turn the publisher switches on, set shadow mode, and allow `C01,C02,C04,C05`. Buy, start and complete a wash on DEV. Expect one `notification_decision` per rule and nothing in the inbox.
2. **Inbox only.** Shadow off, ingest on. Expect the item in the notification centre and on the bell, with no push.
3. **Push to named testers.** Scheduler and push on, provider `expo`, audience set to the test accounts' user IDs. Check C04 and C05 on a physical phone.
4. **More event rules.** C06 to C12, then M01, M03, M06, M08, M10, S05, S06, S08.
5. **Clock rules.** Turn the switch on with S01, S02, M07 and M09 first, then C03, M02, M04, M05, S03, S04, S07. M02 only covers proposals sent after its rule was allowed.
6. **Audience `all`** on DEV, then repeat from step 1 on STG and PROD with separate approval. Each stage has its own bus, table, queues and Expo project IDs.

Turning a rule on does not send anything about the past: events older than 72 hours are ignored, and a daily run missed for longer than its grace period is skipped.

## Rollback

Do the smallest step that stops the problem.

| Problem | Step | Result |
|---|---|---|
| Wrong or too many pushes | `NOTIFICATIONS_PUSH_ENABLED=false` | Pushes stop. Those already queued are closed, not sent later. Inbox stays |
| One bad rule | Remove its code from `NOTIFICATIONS_ENABLED_RULES` | Only that rule stops |
| Bad daily summaries | `NOTIFICATIONS_CLOCK_RULES_ENABLED=false` | Event rules continue |
| Wrong inbox items | `NOTIFICATIONS_INGEST_ENABLED=false` | No new items. Existing ones stay |
| Events cause trouble in an owner service | Turn that service's publisher switch off | Its business flow is unchanged, because events are only extra rows in the same transaction |
| New code at fault | Redeploy the previous version | The table is retained and the new record types are ignored by the old code |

No data migration is involved, so there is nothing to undo in the business tables.

## Monitoring

Alarms in the stack, all named `nv{stage}-bw-notification-*`:

| Alarm | Meaning | First thing to do |
|---|---|---|
| `source-events-dlq-depth` | An owner event broke its contract or kept failing | Read the message, fix the cause, then redrive |
| `push-dispatch-dlq-depth` | A push could not be processed | Check user-service and vendor-service |
| `source-events-age` | Events wait longer than 15 minutes | Check `ingestSourceEvents` errors |
| `relay-errors` | Held and retried pushes are not being queued | Check the table and the queue |
| `clock-rules-errors` | A daily run failed outright | It retries on the next 5-minute tick inside the grace period |
| `receipt-poll-errors` | Receipts are not collected | Check Expo's status |

**Gap: the alarms have no action.** They change colour in CloudWatch but tell nobody. Choose an email address or an SNS topic before the pilot.

Useful log events: `notification_decision` (which rule did what, and why not), `clock_rule_run` (created and failed per run), `push_dispatch_result`, `push_provider_misconfigured`, `internal_dependency_failed`. They hold IDs and codes only, never tokens, names or message text.

## Failure behaviour

| Failure | What happens |
|---|---|
| Expo is down | The push retries, up to 6 times, until it expires. Wash, payment and assignment are not affected |
| Expo gives no answer after a send | Marked `ambiguous` and never resent, because a lost push is better than two |
| Preferences or membership cannot be read | The push waits. It is never sent on a guess |
| The same event arrives twice | One notification |
| One vendor cannot be read during a daily run | The others get theirs, and only the failed one is retried |

## Scale and cost

- A daily run reads each service date once from an index, page by page. No rule scans a table.
- A run works through its recipients in one function, 10 at a time, inside a 290-second limit. It resumes on the next tick, so a large day finishes late, not never. Measure before roughly 10,000 recipients per run, and split the run by vendor then.
- Fixed cost is small: three timers (about 43,000 runs of the relay and 8,600 each of the other two per month) and the queues. The rest grows with the number of notifications.
- Inbox items are kept 90 days, delivery records 60 days, duplicate markers 400 days.

## Privacy and access

- Push payloads carry an ID and a route name. Push text has no number plate, location, amount, phone number, vendor or crew name.
- Role and vendor are looked up on the server when the inbox is read and again just before each push. Someone removed from a vendor gets no further pushes and cannot open that inbox.
- There is no API to send a notification.
- Signing out removes the device. If the app is offline at that moment, the device stays registered until the next person registers on it.
- A tap made while signed out opens its screen only after the service confirms the message belongs to the person who signed in.
- Still open: rate limits on the device and inbox routes, removal of data for deleted accounts, and an Identity event when a session is revoked.
