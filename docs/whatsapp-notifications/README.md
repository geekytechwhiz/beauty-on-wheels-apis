# WhatsApp business notifications

Reusable WhatsApp delivery for Carish. Business notifications use the internal registry. Authorized callers can also send any approved Meta template by name.

## Architecture

Business Service → EventBridge → SQS → Notification Service → WhatsApp Channel Service → Meta Cloud API

- Business services keep publishing the existing domain events. They never see Meta template names.
- Notification Service resolves recipients, preferences, canonical context and the internal notification type, then calls WhatsApp Channel Service.
- WhatsApp Channel Service owns the template registry, payload build, send, webhook status and inbound interactions.

Push and WhatsApp are independent. A WhatsApp failure does not stop inbox or push.

## Sending modes

**Mode A — registry.** `notificationType` or a registered `templateKey` such as `WASH_SCHEDULE_CONFIRMED` or `hello_world`. Unknown internal keys are rejected.

**Mode B — direct Meta template.** `templateName`, a Meta-style `template.name`, or an unregistered lowercase `templateKey`. The name is sent to Meta without a local business-registry entry. Newly approved templates can be sent after they appear in the WABA inventory.

## What is enabled today

The live WABA inventory is retrieved with `GET /{WABA_ID}/message_templates`. Registry-based automated delivery remains enabled only for templates that are approved and mapped:

| Template | Status | Use |
|---|---|---|
| `hello_world` | APPROVED | Connectivity test |
| `appointment_confirmed` | APPROVED | Initial wash schedule confirmed (`WASH_SCHEDULE_CONFIRMED`) |

The ten `carish_*` templates were not present on the configured WABA when this was verified. Direct send of those names returns `NOT_FOUND` until they exist and are approved. Automated delay and refund notifications stay disabled because those business events are still missing.

## Runtime switches

All of these default to off or empty:

- `NOTIFICATIONS_WHATSAPP_ENABLED=true`
- `NOTIFICATIONS_WHATSAPP_AUDIENCE` — comma-separated user ids, or `all`
- `WHATSAPP_BASE_URL` — WhatsApp Channel Service base URL
- `INTERNAL_SERVICE_TOKEN` — shared internal bearer
- User must have **saved** preferences with `whatsapp: true`. Default GET preferences are not treated as consent.

## Integration test mode

Local and DEV only. Disabled by default. Production ignores the flag.

- `NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE=true`
- `NOTIFICATIONS_WHATSAPP_TEST_TEMPLATE_NAME=appointment_confirmed`
- `NOTIFICATIONS_WHATSAPP_TEST_TEMPLATE_LANGUAGE=en_US`
- `NOTIFICATIONS_WHATSAPP_TEST_RECIPIENT` — authorized test mobile. Missing value skips test delivery.

When this mode is on, Notification Service sends the approved `appointment_confirmed` template with the fixed body values `Arun`, `02 January 2027`, `Exterior Wash`, `CR10245` to the configured test recipient. Original notification type, rule, business entity and correlation id stay on the delivery record. Preferences, quiet hours and business-key idempotency still apply.

Synthetic events: `POST /internal/notifications/events` with the internal bearer.
Scheduled rules for one date: `POST /internal/notifications/clock-rules` with `{ "operationalDate": "YYYY-MM-DD" }`. That hook also sends S07 window reminders immediately and any already-due M02 or S07 intents. Production clock times stay unchanged.

Turn the mode off and keep the existing registry mappings when the Carish templates are approved.

## Developer tests

Authenticated `POST /whatsapp/messages` and `GET /whatsapp/templates` (service token). Do not expose these as public APIs.

**A — connectivity**

```json
{ "to": "<test_recipient>", "templateKey": "hello_world" }
```

**B — registered parameterized template**

```json
{
  "to": "<test_recipient>",
  "templateKey": "appointment_confirmed",
  "parameters": ["Arun", "01 January 2027", "Car wash schedule", "plan-1"]
}
```

**C — business notification**

```json
{
  "to": "<test_recipient>",
  "notificationType": "WASH_SCHEDULE_CONFIRMED",
  "context": {
    "customerName": "Arun",
    "formattedVisitDate": "01 January 2027",
    "serviceName": "Car wash schedule",
    "confirmationNumber": "plan-1"
  }
}
```

**D — direct Meta template**

```json
{
  "to": "<test_recipient>",
  "templateName": "carish_refund_completed",
  "languageCode": "en_US",
  "components": [
    {
      "type": "body",
      "parameters": [
        { "type": "text", "text": "Arun" },
        { "type": "text", "text": "299" },
        { "type": "text", "text": "05 January 2027" },
        { "type": "text", "text": "REF10245" }
      ]
    }
  ]
}
```

Replace the body parameters with the approved template definition from `GET /whatsapp/templates/{templateName}`.

**E — template replacement**

Change only the registry entry for a notification type: `metaName`, `language`, `requiredVariables` and `bodyParameters`. Business publishers, scheduling, orchestration and the sender stay the same.

Import [Carish-WhatsApp.postman_collection.json](./Carish-WhatsApp.postman_collection.json). Set `serviceToken`, `testRecipient`, `templateName` and `languageCode`. Do not put Meta access tokens in that collection.

See [implementation-report.md](./implementation-report.md), [template-customization.md](./template-customization.md) and [e2e-integration-report.md](./e2e-integration-report.md).
