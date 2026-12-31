# WhatsApp business notification integration report

Date: 31 December 2026. Local Notification Service (`localhost:4020`) and WhatsApp Channel Service (`localhost:4010`). Integration test mode was on. The authorized test recipient is recorded as `********3199`. Nothing was committed, pushed or deployed.

## 1. Outcome

Every applicable existing notification rule can start a WhatsApp send with the approved `appointment_confirmed` template and the fixed body values `Arun`, `02 January 2027`, `Exterior Wash`, `CR10245`. Pending Carish templates are not required. Original rule, notification type, business entity, correlation id and business-key idempotency stay intact.

Meta accepted the local integration-test sends and returned provider message ids. Handset delivery receipts were not observed: Meta status webhooks go to the deployed callback, not to localhost, and the local channel process keeps delivery records in memory.

Genuine purchase, booking, wash complete and similar DEV API workflows were not executed. Those APIs need a customer or partner session, the local Notification Service is not the DEV SQS consumer, and a live DEV mutation would notify real recipients through the deployed notification service. Deploy was out of scope.

## 2. Architecture reused

Business Service → existing domain event → EventBridge → SQS → Notification Service → existing rule → WhatsApp integration test override → WhatsApp Channel Service → Meta Cloud API

WhatsApp is not called from Booking, Vendor, Availability, Catalog or Review. WhatsApp failures stay inside `WhatsAppDispatchService` and do not roll back inbox, push, booking or payment work.

SMS exists as a user preference flag. Notification Service has no SMS sender.

## 3. Trigger inventory

User request ids and repository rule codes differ. The table uses repository codes.

| Rule | Business trigger | Source | Event or schedule | WhatsApp type in test mode | Reused |
|---|---|---|---|---|---|
| C01 | Customer package purchased and activated | Booking | `CustomerPlan.Activated` | `PACKAGE_ACTIVATED` | Yes |
| C02 | Initial wash schedule confirmed | Booking | Same event, V2 with visits | `WASH_SCHEDULE_CONFIRMED` | Yes |
| C03 | Tomorrow's wash reminder | Clock | Daily 19:00 | `WASH_REMINDER` | Yes |
| C04 | Wash started | Booking | `PackageVisit.Started` | Rule code `C04` (test-mode fallback) | Yes |
| C05 | Wash completed | Booking | `PackageVisit.Completed` | `WASH_COMPLETED` | Yes |
| C06 | Wash rescheduled | Booking | `PackageVisit.Rescheduled` | `WASH_RESCHEDULED` | Yes |
| C07 | Wash cancelled | Booking | `PackageVisit.Cancelled` | `WASH_CANCELLED` | Yes |
| C08 | Customer assistance required | Booking | `VisitIssue.Reported` access issues | `CUSTOMER_ACTION_REQUIRED` | Yes |
| C09 | Subscription renewal reminder | Booking | `CustomerPlan.RenewalDue` | `RENEWAL_REMINDER` | Yes |
| C10 | Subscription renewed | Booking | `CustomerPlan.Renewed` | `SUBSCRIPTION_RENEWED` | Yes |
| C11 | Payment failed | Booking | `CustomerPlan.PaymentFailed` | `PAYMENT_FAILED` | Yes |
| C12 | Subscription cancelled | Booking | `CustomerPlan.Cancelled` | `SUBSCRIPTION_CANCELLED` | Yes |
| M01 | New capacity proposal | Vendor | `CapacityProposal.Sent` | `PARTNER_NEW_PROPOSAL` | Yes |
| M02 | Proposal deadline reminder | Clock intent | 24h before `responseDeadline` | Rule code `M02` fallback | Yes, not fired in this run |
| M03 | Commitment activated | Vendor | `VendorCommitmentActivated` | Rule code `M03` fallback | Yes |
| M04 | Tomorrow's workload summary | Clock | Daily | `MANAGER_DAILY_WORKLOAD` | Yes |
| M05 | Today's operations summary | Clock | Daily | Rule code `M05` fallback | Yes |
| M06 | Staff unavailable with work that day | Availability | `StaffAvailability.Changed` | Rule code `M06` fallback | Yes |
| M07 | Crew understaffed | Clock | Daily | `CAPACITY_SHORTAGE` | Yes, suppressed when staffed |
| M08 | Capacity shortfall | Availability | `CapacityShortfallDetected` | `CAPACITY_SHORTAGE` | Yes |
| M09 | Washes left unassigned | Clock | Daily | `CAPACITY_SHORTAGE` | Yes, suppressed when none |
| M10 | Operational or quality exception | Booking, Review | `VisitIssue.Reported`, `QualityCase.Opened` | `OPERATIONAL_EXCEPTION` | Yes |
| S01 | Tomorrow's availability request | Clock | Daily | `STAFF_AVAILABILITY` | Yes |
| S02 | Availability follow-up | Clock | Daily | `STAFF_AVAILABILITY` | Yes |
| S03 | Tomorrow's crew schedule | Clock | Daily | `CREW_DAILY_WORKLOAD` | Yes |
| S04 | Today's crew schedule | Clock | Daily | Rule code `S04` fallback | Yes |
| S05 | Assigned schedule changed | Booking | Crew change or same-crew reschedule | `CREW_SCHEDULE_CHANGED` | Yes |
| S06 | Assigned schedule cancelled or removed | Booking | Crew change or cancel | `CREW_SCHEDULE_CHANGED` | Yes |
| S07 | Service window about to start | Clock | Window lead time; DEV date hook sends immediately | Rule code `S07` fallback | Yes |
| S08 | Operations reply on a crew issue | Booking | `VisitIssue.Updated` | Rule code `S08` fallback | Yes |

### Additional requested events

| Requested trigger | Finding |
|---|---|
| Booking creation | Covered by C01/C02 on `CustomerPlan.Activated` after payment and activation. Plan creation before payment has no notification rule. |
| Catalogue package create or publish | No customer notification. Creating a catalogue package is not a purchase. |
| Package, community, vendor, crew, staff, wash assignment | Crew/wash assignment uses S05/S06. There is no separate customer WhatsApp for catalogue assignment. |
| Wash started / completed / cancel / reschedule | C04, C05, C07, C06. |
| Customer review submitted | No notification rule. |
| Service issue reported | C08 and M10. |
| Rewash assigned / completed | No rewash events exist in the repository. |

### Missing business events

| Gap | Owning workflow | Action taken |
|---|---|---|
| Wash delayed | No delay event or publisher | Documented. No fabricated event. |
| Refund completed | Late-payment recovery defaults to `manualReview`. A Razorpay refund can be requested only when refund policy is enabled. No `Refund.Completed` event is published. | Documented. No fabricated event. |

## 4. Integration test mode

Central override lives in Notification Service, before Channel Service business-template validation.

When `NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE=true` and the stage is not production:

- Every eligible rule sends the Meta-style `appointment_confirmed` payload built in one place.
- Recipient is `NOTIFICATIONS_WHATSAPP_TEST_RECIPIENT`.
- Missing test recipient skips WhatsApp and does not send dummy content to the real phone.
- Preferences, saved WhatsApp consent, quiet hours, allowlists on the Channel Service, audience flags and business-key idempotency still apply.
- Unmapped rules such as C04, M05, S04, S07 and S08 dispatch in test mode using the rule code as the notification type.
- Production ignores the flag.

The existing registry mappings are unchanged. `WASH_COMPLETED` and the other pending keys remain disabled for normal registry sends.

## 5. Environment

Notification Service, local/DEV only:

```env
NOTIFICATIONS_WHATSAPP_ENABLED=true
NOTIFICATIONS_WHATSAPP_AUDIENCE=all
NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE=true
NOTIFICATIONS_WHATSAPP_TEST_TEMPLATE_NAME=appointment_confirmed
NOTIFICATIONS_WHATSAPP_TEST_TEMPLATE_LANGUAGE=en_US
NOTIFICATIONS_WHATSAPP_TEST_RECIPIENT=<authorized_test_mobile>
WHATSAPP_BASE_URL=<environment WhatsApp Channel Service URL>
INTERNAL_SERVICE_TOKEN=<shared internal bearer>
STAGE=dev
```

Aliases also accepted: `WHATSAPP_INTEGRATION_TEST_MODE`, `WHATSAPP_TEST_TEMPLATE_NAME`, `WHATSAPP_TEST_TEMPLATE_LANGUAGE`, `WHATSAPP_TEST_RECIPIENT`.

WhatsApp Channel Service still needs `WHATSAPP_TEST_RECIPIENTS` to include the same authorized mobile in development mode.

Defaults remain off. Production must leave integration test mode false.

## 6. Safety and identity

- Dummy `appointment_confirmed` content is sent only to the configured test recipient.
- Test mode does not bypass preferences or consent. Local tests used a mock user service that returns saved `whatsapp: true`.
- Idempotency stays `whatsapp:${businessKey}` from the original rule, recipient and facts. Same template and test phone do not collapse different business events.
- Channel delivery records store `originalNotificationType`, `originalTemplateName`, `resolvedTemplateName`, `integrationTestMode`, `ruleCode` and `businessEntityId`.
- Logs include event name, rule, original and resolved template, test-mode flag, masked recipient, correlation id, provider message id and status. Tokens are not logged.

Staff availability WhatsApp in this phase is an outbound template send. `appointment_confirmed` has no quick-reply buttons. Existing interactive webhook handling was left unchanged.

## 7. Developer test hooks

Authenticated, disabled in production:

- `POST /internal/notifications/events` — synthetic owner event ingest. Separate from genuine business APIs.
- `POST /internal/notifications/clock-rules` with `{ "operationalDate": "YYYY-MM-DD" }` — runs daily rules for that date, sends S07 window reminders immediately, and drains already-due M02/S07 intents. Production clock times are unchanged.

## 8. Files

Created:

- `apps/notification-service/src/whatsapp/integration-test.ts`
- `apps/notification-service/src/whatsapp/integration-test.spec.ts`
- `apps/notification-service/src/handlers/internal.ts`
- `apps/notification-service/src/handlers/internal.spec.ts`
- `apps/notification-service/.env.example`
- `docs/whatsapp-notifications/e2e-integration-report.md`

Modified:

- `apps/notification-service/src/whatsapp/dispatch.service.ts`
- `apps/notification-service/src/whatsapp/dispatch.service.spec.ts`
- `apps/notification-service/src/whatsapp/channel.client.ts`
- `apps/notification-service/src/services/ingest.service.ts`
- `apps/notification-service/src/services/clock-rules.service.ts`
- `apps/notification-service/src/domain/rules.ts` — C02 no longer attaches an unused `date` variable
- `apps/notification-service/src/configs/env.config.ts`
- `apps/notification-service/src/index.ts`
- `apps/notification-service/serverless.yml`
- `apps/whatsapp-channel-service/src/services/whatsapp-message.service.ts`
- `apps/whatsapp-channel-service/src/services/message-http.ts`
- `apps/whatsapp-channel-service/src/types/domain.ts`
- `apps/whatsapp-channel-service/src/repositories/conversation.repository.ts`
- `docs/whatsapp-notifications/Carish-WhatsApp.postman_collection.json`
- `docs/whatsapp-notifications/README.md`

Services impacted: Notification Service and WhatsApp Channel Service. Booking, Vendor, Availability, Catalog and Review publishers were not changed.

## 9. Test results

| Suite | Result |
|---|---|
| WhatsApp Channel Service Jest | 115 passed |
| Notification Service Jest | 139 passed, 91 skipped (DynamoDB Local suites) |

Regression:

| Check | Result |
|---|---|
| Direct `appointment_confirmed` | Meta accepted `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSQTNCMzlCN0JDNTQ2MzdFQjY0AA==` |
| Direct `hello_world` | Meta accepted `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSRjMzRDZENjE2MDIzQUM2MkNGAA==` |
| Registry `WASH_COMPLETED` without test override | HTTP 400, template disabled |
| Duplicate C05 synthetic event | Same wamid, `idempotentReplay: true` |
| Different rules | Independent wamids |
| Missing test recipient | Unit test: WhatsApp skipped |
| Production flag | Unit test: mode stays off; internal hooks return 403 |
| Test mode off | Channel client sends the existing registry notification payload |

## 10. End-to-end table

`Delivered` is `not observed` wherever Meta accepted the message but no webhook reached the local channel.

| Business event | Source service | Notification rule | WhatsApp invoked | Meta accepted | Delivered | Status |
|---|---|---|---|---|---|---|
| Package purchased and activated | Booking | C01 | Yes | Yes | not observed | Synthetic `CustomerPlan.Activated` |
| Initial wash schedule confirmed | Booking | C02 | Yes | Yes | not observed | Synthetic, same event as C01 |
| Tomorrow's wash reminder | Clock, live agenda 2027-01-01 | C03 | Yes | Yes | not observed | Scheduled rule against live DEV agenda |
| Wash started | Booking | C04 | Yes | Yes | not observed | Synthetic `PackageVisit.Started` |
| Wash completed | Booking | C05 | Yes | Yes | not observed | Synthetic `PackageVisit.Completed` |
| Wash cancelled | Booking | C07 | Yes | Yes | not observed | Synthetic `PackageVisit.Cancelled` |
| Wash rescheduled | Booking | C06 | Yes | Yes | not observed | Synthetic `PackageVisit.Rescheduled` |
| Customer assistance required | Booking | C08 | Yes | Yes | not observed | Synthetic `VisitIssue.Reported` |
| Renewal reminder | Booking | C09 | Yes | Yes | not observed | Synthetic `CustomerPlan.RenewalDue` |
| Subscription renewed | Booking | C10 | Yes | Yes | not observed | Synthetic `CustomerPlan.Renewed` |
| Payment failed | Booking | C11 | Yes | Yes | not observed | Synthetic `CustomerPlan.PaymentFailed` |
| Subscription cancelled | Booking | C12 | Yes | Yes | not observed | Synthetic `CustomerPlan.Cancelled` |
| New capacity proposal | Vendor | M01 | Yes | Yes | not observed | Synthetic `CapacityProposal.Sent` |
| Proposal deadline reminder | Clock intent | M02 | No | n/a | n/a | Intent is planned after M01; due time was not reached |
| Commitment activated | Vendor | M03 | Yes | Yes | not observed | Synthetic `VendorCommitmentActivated` |
| Tomorrow's workload summary | Clock, live agenda | M04 | Yes | Yes | not observed | Scheduled rule against live DEV agenda |
| Today's operations summary | Clock, live agenda | M05 | Yes | Yes | not observed | Scheduled rule against live DEV agenda |
| Staff unavailable | Availability | M06 | Yes | Yes | not observed | Synthetic with live vendor, staff and date |
| Crew understaffed | Clock | M07 | No | n/a | n/a | Suppressed: assigned crew had enough available staff |
| Capacity shortage | Availability | M08 | Yes | Yes | not observed | Synthetic `CapacityShortfallDetected` |
| Unassigned washes | Clock | M09 | No | n/a | n/a | Suppressed: the live visit already had a crew |
| Operational exception | Booking | M10 | Yes | Yes | not observed | Synthetic crew `VisitIssue.Reported` |
| Quality case opened | Review | M10 | Yes | Yes | not observed | Synthetic `QualityCase.Opened` |
| Staff availability request | Clock, live agenda and roster | S01 | Yes | Yes | not observed | Scheduled; outbound template only |
| Staff availability follow-up | Clock, live agenda and roster | S02 | Yes | Yes | not observed | Scheduled; outbound template only |
| Crew tomorrow schedule | Clock, live agenda and roster | S03 | Yes | Yes | not observed | Two staff recipients |
| Crew today schedule | Clock, live agenda and roster | S04 | Yes | Yes | not observed | Two staff recipients |
| Crew assignment changed | Booking | S05 | Yes | Yes | not observed | Synthetic crew change and same-crew reschedule |
| Crew assignment removed | Booking | S06 | Yes | Yes | not observed | Synthetic crew change and cancel |
| Window starting | Clock, live agenda | S07 | Yes | Yes | not observed | DEV date hook sent window reminders immediately |
| Issue action or resolution | Booking | S08 | Yes | Yes | not observed | Synthetic `VisitIssue.Updated` |
| Purchase / booking / complete wash on DEV APIs | Booking | C01–C05 | No | n/a | n/a | Genuine workflow blocked: no session, local service is not the DEV consumer, deploy not authorized |
| Wash delayed | none | none | No | n/a | n/a | Business event missing |
| Refund completed | Booking checkout | none | No | n/a | n/a | Refund completion event missing |

Provider ids from the integration-test run, recipient masked:

| Rule | Provider message id |
|---|---|
| C01 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSNDYyODkxQkQyNDZDNDZCOUVGAA==` |
| C02 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSRjVBODIzQzlGN0M5NjU3RkRFAA==` |
| C03 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSRTEwODUxNDJFM0VBOUFFQjVBAA==` |
| C04 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSRjhFQTMxOTY0NkEyODFEQ0VBAA==` |
| C05 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSQzQ3NjRFN0UzRjgyNTdBQTUwAA==` |
| C06 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSMjQyMkNGRTA1M0I5MUI1NUUxAA==` |
| C07 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSODlCOTQxODA4OUI1NkFCMDlFAA==` |
| C08 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSQjA4RjFGMjNGMDZCNzQ5QUQ2AA==` |
| C09 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSQkI1QjZCNjIxNDY0MUJDQ0JBAA==` |
| C10 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSQ0YzQjEzRjc0NzRENUZFMkNBAA==` |
| C11 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSNzBBQzM4QTZGMDEwRjg1NDYwAA==` |
| C12 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSODE1RjE2M0Y4MjM5MjI4Mzg4AA==` |
| M01 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSMkYwRDg4MkIxMDlDQjc0MEEzAA==` |
| M03 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSNDcyRTNCOEI5REJCQTMxODg1AA==` |
| M04 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSMTg3NDRCQTQ1OEM2NTdBMTU4AA==` |
| M05 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSNjcxQzY5NzNBODExODRFQTE1AA==` |
| M06 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSRUU3Q0I4NzZFQ0QzNEIyN0VFAA==` |
| M08 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSODEyMzZGQjYyMDlDOTQ3M0NBAA==` |
| M10 issue | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSQkZENDFDNTVBRTQwODAzMDJFAA==` |
| M10 quality | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSODM1NTNEMjVCMDQ3ODQ0NEIxAA==` |
| S01 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSQzEwQjQ3MzEzNjkzMDY4NDREAA==` |
| S02 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSMUFFMzQzRDkyN0I3RTMzNTdCAA==` |
| S03 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSODU5REM2NkE0N0FGMzdFRUQxAA==` |
| S04 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSN0UxMUVDRDc4MUM1MDgwMUQzAA==` |
| S05 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSQUQxQUY4MDgzN0MzM0RGRjA4AA==` |
| S06 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSMjlCOEM2Q0Q3OEU0NUVBOUVBAA==` |
| S07 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSNjJGMDIxOEEwOUJBMDY0ODY1AA==` |
| S08 | `wamid.HBgMOTE5MDM3MjQzMTk5FQIAERgSRTkwRjU1OERBNzA3NjQ3MjJCAA==` |

Scheduled C03, M04, M05, S01–S04 and S07 used live DEV visit agenda and staff availability for 2027-01-01, with local mock user and vendor recipient directories so messages could not go to real customer, manager or crew phones.

## 11. Local and DEV testing

1. Start WhatsApp Channel Service offline on port 4010 and Notification Service offline on port 4020.
2. Point `WHATSAPP_BASE_URL` at the channel service for that environment. Do not hardcode localhost in a deployed configuration.
3. Set the integration test env vars above. Keep `WHATSAPP_TEST_RECIPIENTS` on the channel service.
4. Confirm `POST /whatsapp/messages` still sends `appointment_confirmed`.
5. Post synthetic events to `/internal/notifications/events` with the internal bearer.
6. Run `/internal/notifications/clock-rules` for a date that has paid visits.
7. Read Notification Service `whatsapp_dispatch_result` logs and Channel Service `meta_api_response` ids.
8. After deploy, confirm Meta status webhooks update delivery records to `delivered`.

Import `docs/whatsapp-notifications/Carish-WhatsApp.postman_collection.json`. Set `baseUrl`, `notificationBaseUrl`, `serviceToken` and `testRecipient`. Do not put Meta tokens in the collection.

## 12. Switching to approved Carish templates

1. Update the existing registry entry: Meta name, language, parameter mapping, `approved` and `enabled`.
2. Disable `NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE`.
3. Send one real business notification and confirm canonical context fields fill the approved template.

No change is required in business publishers, Booking or Vendor workflows, EventBridge, SQS, notification rules, scheduled rules, the Meta sender, or delivery tracking. Canonical context is still built on every dispatch so real parameters can be mapped later.

## 13. Remaining gaps

- Genuine DEV business operations were not run in this session.
- Handset delivery receipts were not confirmed on localhost.
- Wash delayed and refund completed have no owner events.
- V2 visits still cannot be cancelled or rescheduled one at a time; C06/C07 follow the existing booking rules.
- Catalogue package publication, customer review submission and rewash have no notification rules.
- Interactive staff availability replies need the later approved quick-reply template.
- M02 was planned by M01 ingest and was not due during this run.
- M07 and M09 correctly sent nothing for the live 2027-01-01 agenda.
