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

See [implementation-report.md](./implementation-report.md) and [template-customization.md](./template-customization.md).
