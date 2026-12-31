# Future Carish template customization

Business handlers already build a canonical context. Replacing a Meta template is a registry change.

## Current mapping

```typescript
{
  notificationType: 'WASH_SCHEDULE_CONFIRMED',
  templateName: 'appointment_confirmed',
  languageCode: 'en_US',
  parameterSources: [
    'customerName',
    'formattedVisitDate',
    'serviceName',
    'confirmationNumber',
  ],
}
```

This lives in `apps/whatsapp-channel-service/src/templates/registry.ts` under `WASH_SCHEDULE_CONFIRMED`.

## Future mapping

When Meta approves `carish_wash_schedule`:

```typescript
{
  notificationType: 'WASH_SCHEDULE_CONFIRMED',
  templateName: 'carish_wash_schedule',
  languageCode: 'en_US',
  parameterSources: [
    'customerName',
    'vehicleNumber',
    'formattedVisitDate',
    'visitWindow',
  ],
}
```

Update `metaName`, `requiredVariables` and `bodyParameters`. Set `enabled: true` and `approved: true`.

No change is required in Booking, Vendor, Availability, EventBridge publishers, clock rules, Notification orchestration, the generic sender, or delivery tracking, provided the canonical context already contains the new fields.

If a future template needs a field that is not in the context yet, enrich `buildCanonicalContext` in Notification Service. Do not put Meta template names in owner services.

## Direct Meta template sending

Authorized callers can send an approved Meta template without registering it as a business notification:

```json
{
  "to": "<test_recipient>",
  "templateName": "carish_refund_completed",
  "languageCode": "en_US",
  "components": [
    {
      "type": "body",
      "parameters": [
        { "type": "text", "text": "Arun" }
      ]
    }
  ]
}
```

Use `GET /whatsapp/templates/{templateName}` to read the approved body and parameter order before sending. Direct send does not enable automated business delivery.

## Enabling a currently pending use case

1. Confirm the approved template body matches the business meaning. Do not reuse grocery or connectivity samples.
2. Point the notification type at that template and list only the parameters the template requires.
3. Turn `enabled` on.
4. Send Test B and Test C to an authorized DEV recipient.
