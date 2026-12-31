# WhatsApp business notifications

Reusable WhatsApp delivery for Carish, using approved Meta templates already on the configured WhatsApp Business Account. Custom Carish templates are not created in this phase.

## Architecture

Business Service → EventBridge → SQS → Notification Service → WhatsApp Channel Service → Meta Cloud API

- Business services keep publishing the existing domain events. They never see Meta template names.
- Notification Service resolves recipients, preferences, canonical context and the internal notification type, then calls WhatsApp Channel Service.
- WhatsApp Channel Service owns the template registry, payload build, send, webhook status and inbound interactions.

Push and WhatsApp are independent. A WhatsApp failure does not stop inbox or push.

## What is enabled today

The live WABA inventory (retrieved with `GET /{WABA_ID}/message_templates`) contains seven templates. Only these are suitable for Carish traffic:

| Template | Status | Use |
|---|---|---|
| `hello_world` | APPROVED | Connectivity test |
| `appointment_confirmed` | APPROVED | Initial wash schedule confirmed (`WASH_SCHEDULE_CONFIRMED`) |

Grocery sample templates (`jaspers_market_*`) are unrelated and are not used. `appointment_confirmation_v1` is still `PENDING` and is not sent.

Every other Phase 1 use case is wired through the existing notification rules, with WhatsApp delivery left **disabled** until a suitable approved template exists.

## Runtime switches

All of these default to off or empty:

- `NOTIFICATIONS_WHATSAPP_ENABLED=true`
- `NOTIFICATIONS_WHATSAPP_AUDIENCE` — comma-separated user ids, or `all`
- `WHATSAPP_BASE_URL` — WhatsApp Channel Service base URL
- `INTERNAL_SERVICE_TOKEN` — shared internal bearer
- User must have **saved** preferences with `whatsapp: true`. Default GET preferences are not treated as consent.

## Developer tests

Authenticated `POST /whatsapp/messages` (service token). Do not expose this as a public send API.

**A — connectivity**

```json
{ "to": "<test_recipient>", "templateKey": "hello_world" }
```

**B — dynamic template**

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

**D — template replacement**

Change only the registry entry for `WASH_SCHEDULE_CONFIRMED`: `metaName`, `language`, `requiredVariables` and `bodyParameters`. Business publishers, scheduling, orchestration and the sender stay the same.

Import [Carish-WhatsApp.postman_collection.json](./Carish-WhatsApp.postman_collection.json) for tests A–C. Set `serviceToken` and `testRecipient`. Do not put Meta access tokens in that collection.

See [implementation-report.md](./implementation-report.md) and [template-customization.md](./template-customization.md).
