# WhatsApp notification implementation report

Discovery date: 31 December 2026. Template inventory was read from the configured WABA. Access tokens were not logged.

## 1. Postman collection capability discovery

The Meta collection at `docs/WhatsApp Cloud API.postman_collection.json` covers:

- Send template messages: text body parameters, media headers, interactive URL and quick-reply buttons
- Template list and get: `GET /{WABA-ID}/message_templates`
- Language object `{ code }`
- Parameter types: text, currency, date_time, image, payload
- Named parameters via `parameter_name`
- Webhooks: inbound messages, button replies, statuses `sent` / `delivered` / `read` / `failed`
- Provider errors on the Graph messages endpoint

Example templates in the collection (`hello_world`, promotional samples) are documentation only. They are not assumed to exist on this WABA.

## 2. Actual WABA template inventory

| Name | Status | Category | Language | Parameters | Buttons |
|---|---|---|---|---|---|
| `hello_world` | APPROVED | UTILITY | en_US | none | none |
| `appointment_confirmed` | APPROVED | UTILITY | en_US | `{{1}}` name, `{{2}}` date, `{{3}}` service, `{{4}}` confirmation number | none |
| `appointment_confirmation_v1` | PENDING | UTILITY | en_US | five body params | static URL |
| `jaspers_market_order_confirmation_v1` | APPROVED | UTILITY | en_US | name, order number, delivery date | URL |
| `jaspers_market_plain_text_v1` | APPROVED | MARKETING | en_US | none | none |
| `jaspers_market_image_cta_v1` | APPROVED | MARKETING | en_US | image header | URL |
| `jaspers_market_media_carousel_v1` | APPROVED | MARKETING | en_US | carousel | URL |

## 3. Suitability matrix

| Business use case | Meta example / WABA template | Available in WABA | Approved | Required parameters | Suitability |
|---|---|---|---|---|---|
| C01 Package purchased | none matching subscription activation | — | — | — | NO_SUITABLE_TEMPLATE |
| C02 Initial wash schedule confirmed | `appointment_confirmed` | yes | yes | name, date, service, confirmation number | SUITABLE_MATCH |
| C03 Tomorrow's wash reminder | none | — | — | — | NO_SUITABLE_TEMPLATE |
| C04 Wash completed | none | — | — | — | NO_SUITABLE_TEMPLATE |
| C05 Wash cancelled | none | — | — | — | NO_SUITABLE_TEMPLATE |
| C06 Wash rescheduled | none | — | — | — | NO_SUITABLE_TEMPLATE |
| C07 Wash delayed | none; no delay event | — | — | — | NO_SUITABLE_TEMPLATE |
| C08 Customer assistance | none | — | — | — | NO_SUITABLE_TEMPLATE |
| C09 Renewal reminder | none | — | — | — | NO_SUITABLE_TEMPLATE |
| C10 Subscription renewed | none | — | — | — | NO_SUITABLE_TEMPLATE |
| C11 Payment failed | none | — | — | — | NO_SUITABLE_TEMPLATE |
| C12 Refund completed | none; no refund-completed event | — | — | — | NO_SUITABLE_TEMPLATE |
| C13 Subscription cancelled | none | — | — | — | NO_SUITABLE_TEMPLATE |
| M01 New capacity proposal | none | — | — | — | NO_SUITABLE_TEMPLATE |
| M02 Tomorrow workload | none | — | — | — | NO_SUITABLE_TEMPLATE |
| M03 Capacity shortage | none | — | — | — | NO_SUITABLE_TEMPLATE |
| M04 Operational exception | none | — | — | — | NO_SUITABLE_TEMPLATE |
| S01 Availability confirmation | none with Available / Not Available | — | — | — | NO_SUITABLE_TEMPLATE |
| S02 Assigned work | none | — | — | — | NO_SUITABLE_TEMPLATE |
| S03 Schedule changed | none | — | — | — | NO_SUITABLE_TEMPLATE |

`jaspers_market_order_confirmation_v1` talks about grocery shipping and was not used.

## 4. Use-case wiring

Notification rule codes follow the existing push matrix, which is not identical to the Phase 1 ids in the request. Mapping:

| Use case | Existing event / clock rule | Selected Meta template | Parameters | Wiring status | Actual delivery status |
|---|---|---|---|---|---|
| C01 Package purchased | `CustomerPlan.Activated` / C01 | none | — | wired, WhatsApp disabled | blocked by missing approved template |
| C02 Schedule confirmed | `CustomerPlan.Activated` / C02 | `appointment_confirmed` | customerName, formattedVisitDate, serviceName, confirmationNumber | wired and enabled in registry | not sent in this session: no authorized test recipient in `WHATSAPP_TEST_RECIPIENTS` |
| C03 Tomorrow reminder | clock C03 | none | — | wired, disabled | blocked by missing approved template |
| C04 Wash completed | `PackageVisit.Completed` / C05 | none | — | wired, disabled | blocked by missing approved template |
| C05 Wash cancelled | `PackageVisit.Cancelled` / C07 | none | — | wired, disabled | blocked by missing approved template |
| C06 Wash rescheduled | `PackageVisit.Rescheduled` / C06 | none | — | wired, disabled | blocked by missing approved template |
| C07 Wash delayed | no domain event | none | — | notification type reserved | not implemented: delay workflow missing |
| C08 Assistance | `VisitIssue.Reported` / C08 | none | — | wired, disabled | blocked by missing approved template |
| C09 Renewal reminder | `CustomerPlan.RenewalDue` / C09 | none | — | wired, disabled | blocked by missing approved template |
| C10 Renewed | `CustomerPlan.Renewed` / C10 | none | — | wired, disabled | blocked by missing approved template |
| C11 Payment failed | `CustomerPlan.PaymentFailed` / C11 | none | — | wired, disabled | blocked by missing approved template |
| C12 Refund completed | no refund-completed event | none | — | notification type reserved | not implemented: refund event missing |
| C13 Cancelled | `CustomerPlan.Cancelled` / C12 | none | — | wired, disabled | blocked by missing approved template |
| M01 Proposal | `CapacityProposal.Sent` / M01 | none | — | wired, disabled | blocked by missing approved template |
| M02 Workload | clock M04 | none | — | wired, disabled | blocked by missing approved template |
| M03 Shortage | clock M07 / M08 / M09 | none | — | wired, disabled | blocked by missing approved template |
| M04 Exception | M10 | none | — | wired, disabled | blocked by missing approved template |
| S01 Availability | clock S01 / S02 | none | — | webhook + Availability command wired; send disabled | interactive send pending template |
| S02 Assigned work | clock S03 | none | — | wired, disabled | blocked by missing approved template |
| S03 Schedule changed | S05 / S06 | none | — | wired, disabled | blocked by missing approved template |

Scheduled WhatsApp uses the existing clock rules (Asia/Kolkata). Push times were left unchanged.

## 5. Delivery verification

- Template listing: succeeded on 31 December 2026 against the configured WABA (`GET /{WABA_ID}/message_templates`, seven templates).
- `hello_world` and `appointment_confirmed` live sends: **not executed**. `WHATSAPP_TEST_RECIPIENTS` is empty, and this session has no authorized test number. Do not treat unit tests as delivery proof.
- Provider message IDs: none from this implementation session
- Unit tests: WhatsApp Channel 93 passed; Notification Service 131 passed (91 Dynamo/local suites skipped); staff availability 14 passed.

## 6. Test harness

Authenticated collection: `docs/whatsapp-notifications/Carish-WhatsApp.postman_collection.json`

## 7. Remaining configuration

- Approve or supply Carish-suitable utility templates for the pending use cases
- Wait for `appointment_confirmation_v1` if it is preferred over `appointment_confirmed`
- Set `NOTIFICATIONS_WHATSAPP_ENABLED`, audience, `WHATSAPP_BASE_URL`, `INTERNAL_SERVICE_TOKEN`
- Users must save WhatsApp preferences; defaults are not consent
- Add authorized DEV recipients before any live send
- Deploy WhatsApp Channel, Notification, Booking, event-platform and Availability after authorization
- Deploy Notification consumers before Booking if `firstServiceDate` is published, because the activation schema is strict
