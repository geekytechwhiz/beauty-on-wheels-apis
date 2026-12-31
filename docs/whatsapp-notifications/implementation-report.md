# WhatsApp notification implementation report

Discovery date: 31 December 2026. Template inventory was read from the configured WABA. Access tokens were not logged.

## 1. Root cause

`POST /whatsapp/messages` accepted Meta template names, then required every name to exist in the local business registry.

- HTTP parsing: `apps/whatsapp-channel-service/src/services/message-http.ts` previously copied `template.name` into `templateKey`.
- Rejection: `WhatsAppMessageService.sendTemplate` in `apps/whatsapp-channel-service/src/services/whatsapp-message.service.ts` called `isTemplateKey()` and threw `Unknown template key: carish_refund_completed`.
- `hello_world` succeeded because that Meta name is also a registry key.

The request never reached Meta.

## 2. Actual WABA template inventory

Configured WABA: Carish `Test Messaging Account`. Live `GET /{WABA_ID}/message_templates` on 31 December 2026 returned seven templates. None of the ten `carish_*` names were present in any status.

| Name | Status | Category | Language | Parameters | Buttons |
|---|---|---|---|---|---|
| `hello_world` | APPROVED | UTILITY | en_US | none | none |
| `appointment_confirmed` | APPROVED | UTILITY | en_US | `{{1}}` name, `{{2}}` date, `{{3}}` service, `{{4}}` confirmation number | none |
| `appointment_confirmation_v1` | PENDING | UTILITY | en_US | five body params | static URL |
| `jaspers_market_order_confirmation_v1` | APPROVED | UTILITY | en_US | name, order number, delivery date | static URL |
| `jaspers_market_plain_text_v1` | APPROVED | MARKETING | en_US | none | none |
| `jaspers_market_image_cta_v1` | APPROVED | MARKETING | en_US | image header | static URL |
| `jaspers_market_media_carousel_v1` | APPROVED | MARKETING | en_US | carousel | URL |

## 3. Sending architecture

- Mode A keeps registry validation, approval, language and parameter mapping.
- Mode B sends `templateName` through the same generic `MetaWhatsAppProvider.sendTemplate`.
- `GET /whatsapp/templates` and `GET /whatsapp/templates/{templateName}` list live WABA metadata with a configurable in-memory TTL (`WHATSAPP_TEMPLATE_CACHE_TTL_SECONDS`, default 60).
- Direct send validates recipient, name, language and component structure. When inventory is available it also checks existence, approval, language and body parameter count. If inventory cannot be retrieved, a structurally valid request is submitted to Meta.

## 4. Registry

Business notification keys remain internal (`WASH_REMINDER`, `REFUND_COMPLETED`, …). They were not remapped to `carish_*` names because those templates are not on the WABA. `WASH_DELAYED` and `REFUND_COMPLETED` stay disabled. Direct testing of a Meta name does not require the registry entry to be enabled.

## 5. Delivery verification

- Template listing against Meta: succeeded. Seven templates, zero `carish_*` templates.
- Local `GET /whatsapp/templates`: returned the same seven templates. `GET /whatsapp/templates/hello_world` returned `APPROVED` / `en_US`. `GET /whatsapp/templates/carish_refund_completed` returned `NOT_FOUND`.
- Local `POST /whatsapp/messages` with `templateName=carish_refund_completed`: no longer returns `Unknown template key`. Current live result is `NOT_FOUND` because the template is absent from the configured WABA.
- Unknown internal key `NOT_A_REAL_NOTIFICATION`: still `VALIDATION_ERROR`.
- Registry `WASH_REMINDER`: still rejected as disabled.
- Live message delivery of `hello_world` / Carish templates in this session: not executed. `WHATSAPP_TEST_RECIPIENTS` is empty.
- Unit tests: WhatsApp Channel 115 passed; Notification Service 131 passed (91 skipped).

## 6. Remaining dependencies

- Create and approve the ten Carish templates on the configured WABA, then confirm body parameter order from `GET /whatsapp/templates/{name}`.
- Remap registry entries only after those templates are approved and the canonical context fields match.
- Keep automated wash-delay and refund-completion WhatsApp disabled until publishers exist.
- Restart serverless-offline after the new `GET /whatsapp/templates` routes are added.
- Deploy WhatsApp Channel Service after authorization. Do not deploy from this session.
