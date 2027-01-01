# WhatsApp Channel Service

Nx microservice for the Beauty on Wheels WhatsApp pilot. It owns the Meta webhook, message formatting, conversation state, channel identity, and delivery consent. Catalog, vendors, vehicles, availability, pricing, bookings, and customer master data stay in their own services.

Reference services for this app are `email-service` (channel delivery, SQS, Serverless) and `vendor-service` / `booking-service` (Nx layout, DynamoDB, platform authorizer, response envelope).

## Local development

Unit tests do not need Meta credentials or AWS:

```bash
npx nx test @api-hub/whatsapp-channel-service
npx nx build @api-hub/whatsapp-channel-service
```

In-memory webhook server (loads `.env`, does not use DynamoDB):

```bash
cp apps/whatsapp-channel-service/.env.example apps/whatsapp-channel-service/.env
node --env-file=apps/whatsapp-channel-service/.env --import tsx apps/whatsapp-channel-service/src/local.ts
```

Serverless Offline, same shape as the other services:

```bash
npx nx serve @api-hub/whatsapp-channel-service
```

That listens on `http://localhost:4010`. Set `WHATSAPP_PROCESS_INLINE=true` in `.env` when you want the webhook Lambda to run the conversation in-process instead of SQS. `serverless-dotenv-plugin` loads `.env` for Offline. `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, and `SERVICE_AUTH_TOKEN` are excluded from the deployed Lambda environment. Leave the token overrides empty so the process reads `WHATSAPP_SECRET_NAME`.

Meta must reach a public HTTPS URL. Forward the local port with a tunnel, then set the callback to:

```text
https://<tunnel-host>/webhooks/whatsapp
```

Examples: `cloudflared tunnel --url http://localhost:4010` or `ngrok http 4010`.

## Meta configuration

1. Create a WhatsApp Cloud API app and phone number.
2. Set the callback URL above and the verify token from `WHATSAPP_VERIFY_TOKEN`.
3. Subscribe to `messages`.
4. Store the access token in the JSON secret named by `WHATSAPP_SECRET_NAME` (dev: `whatsapp-secret`). Add `WHATSAPP_APP_SECRET` to that same secret when the Meta app secret is available. Do not commit either value. The Graph API version is `v25.0`.
5. Approved template names live in `src/templates/registry.ts`. Session messages inside the conversation use text and interactive replies. Templates are for out-of-session notifications.

`GET /webhooks/whatsapp` returns `hub.challenge` as plain text. `POST /webhooks/whatsapp` checks `X-Hub-Signature-256`, then enqueues the body. The inbound worker runs the conversation. Duplicate Meta message ids are acknowledged and not processed twice.

Send a development session text (only when `WHATSAPP_ALLOW_SESSION_TEXT=true`):

```bash
curl -s -X POST http://localhost:4010/dev/whatsapp/messages \
  -H 'content-type: application/json' \
  -H "authorization: Bearer ${INTERNAL_SERVICE_TOKEN}" \
  -H 'x-correlation-id: local-test-1' \
  -d '{"to":"919876543210","message":"Hello from Car Wash WhatsApp!"}'
```

Prefer a registered template (OTP / utility / marketing):

```bash
curl -s -X POST http://localhost:4010/dev/whatsapp/messages \
  -H 'content-type: application/json' \
  -H "authorization: Bearer ${INTERNAL_SERVICE_TOKEN}" \
  -H 'x-idempotency-key: booking-b1-confirm' \
  -d '{"to":"919876543210","purpose":"utility","templateKey":"BOOKING_CONFIRMATION","parameters":{"bookingId":"b1","date":"2026-04-01","amount":"499"}}'
```

A successful response uses the platform envelope. `data.status` is `submitted` when Meta accepted the request (not delivered). `data.messageId` is Meta’s id when present; `data.notificationId` is the internal id. Webhook status events advance delivery to `sent` / `delivered` / `read` / `failed`.

Read delivery status with the same bearer:

```bash
curl -s http://localhost:4010/dev/whatsapp/messages/<notificationId> \
  -H "authorization: Bearer ${INTERNAL_SERVICE_TOKEN}"
```

The response includes the requested template, Meta message id, current status, timestamps and failure details when Meta reported a failed delivery.

Local Offline credentials: `serverless-dotenv-plugin` excludes `WHATSAPP_ACCESS_TOKEN` from the Lambda env. Put the Meta test token in `WHATSAPP_TOKEN` for Offline, or grant `secretsmanager:GetSecretValue` on `WHATSAPP_SECRET_NAME`. Never commit tokens. Empty `WHATSAPP_TOKEN` before deploy.

Auth: send `Authorization: Bearer <INTERNAL_SERVICE_TOKEN>` on this route. `SERVICE_AUTH_TOKEN` overrides that bearer when it is set. A missing or Meta access token in this header returns `401` `AUTHENTICATION_ERROR`. For AWS, uncomment `authorizer: ${self:custom.securedAuthorizer}` on `sendMessage` after `authorizer-service` is deployed. Restart `serverless offline` after pulling these changes so port `4010` loads the new bundle.

## AWS deployment

This service deploys with Serverless Framework, like the other apps. It does not add Terraform.

```bash
cd apps/whatsapp-channel-service
npx serverless deploy --stage dev
```

Create the WhatsApp secret before traffic. The dev name is `whatsapp-secret`. Set `WHATSAPP_SECRET_NAME` per stage. Do not create `nv<stage>-bw/whatsapp/access-token`, `app-secret`, or `service-auth-token`.

The stack creates the conversation table, the inbound queue, and the dead-letter queue. Shared networking, the deployment bucket, and the platform authorizer stay in the platform repository.

## Conversation

Persisted states use camelCase: `welcome`, `mainMenu`, `browseCategory`, `selectService`, `selectProvider`, `selectVehicle`, `selectDate`, `selectSlot`, `priceReview`, `coupon`, `bookingReview`, `bookingConfirmation`, `paymentPending`, `booked`, `myBookings`, `bookingDetails`, `cancelBooking`, `help`, `error`, `expired`.

`MENU` returns to the main menu. `BACK` follows the state table in `src/flows/state-machine.ts`. `STOP` records marketing opt-out. Invalid input re-prompts the current step. An expired row starts a new session.

## Troubleshooting

### “Access denied” — classify the boundary

| Source | Evidence | Fix |
|---|---|---|
| AWS Secrets Manager | Log `whatsapp_secret_read_failed` with `errorName=AccessDeniedException`; HTTP `WHATSAPP_CONFIG_MISSING` and `denialSource=awsSecretsManager` | Grant `secretsmanager:GetSecretValue` on `WHATSAPP_SECRET_NAME`, or set local `WHATSAPP_TOKEN` for Offline |
| AWS DynamoDB | HTTP `WHATSAPP_SEND_FAILED` and `denialSource=awsDynamoDb` | Grant `dynamodb:GetItem`/`PutItem` on `WHATSAPP_CONVERSATION_TABLE`. Local Offline uses an in-memory store and does not need that grant |
| API Gateway / platform authorizer | API Gateway `401`/`403` before Lambda logs | Send a valid Cognito/service bearer; enable only after authorizer-service exists |
| Service token | `denialSource=serviceAuthToken` | Send `Authorization: Bearer <INTERNAL_SERVICE_TOKEN>` (or `SERVICE_AUTH_TOKEN` when that override is set). Do not send the Meta access token in this header. |
| Meta Graph API | Log `meta_api_failed` with `denialSource=metaGraphApi`, `metaErrorCode` (`190` token, `10`/`3` permission, `100`/`33` phone-number object not found or not permitted), `metaFbtraceId` | Refresh system-user token; assign WABA + **phone number** assets to the system user; confirm `WHATSAPP_PHONE_NUMBER_ID` belongs to that WABA; verify test recipients in development mode |
| Marketing consent / allowlist | `403` with consent or allowlist message | Opt-in via STOP/consent flow, or add digits to `WHATSAPP_TEST_RECIPIENTS` |

- Webhook verification returns 403: `WHATSAPP_VERIFY_TOKEN` does not match the Meta console.
- Webhook POST returns 401: `WHATSAPP_APP_SECRET` / `WHATSAPP_LOCAL_APP_SECRET` is missing, or it does not match the Meta app. Signature checks fail closed.
- Customers are asked to finish onboarding: there is no user lookup by phone. Set `WHATSAPP_CUSTOMER_LINKS` for a pilot, or add the user API documented in `INTEGRATION_NOTES.md`.
- Pricing or availability messages: those dependencies are not implemented in this repo. The channel does not invent prices or slots.
- CloudWatch logs use `@api-hub/observability` with PII redaction. Search by `correlationId`, `conversationId`, `whatsappMessageId`, `customerId`, or `bookingId`. Phone numbers are masked.

### Meta dashboard actions (account owner)

1. Create/keep a WhatsApp Cloud API test number and verify test recipients.
2. Create a system user token with `whatsapp_business_messaging` and `whatsapp_business_management`; assign the WABA and phone-number assets.
3. Store the token and app secret in Secrets Manager (`WHATSAPP_SECRET_NAME` JSON). Rotate by updating the secret; Lambdas pick it up on cold start / cache miss.
4. Approve templates whose Meta names match `src/templates/registry.ts` (`auth_otp_v1`, booking/payment templates, `marketing_offer_v1`).
5. Subscribe the public HTTPS callback to `messages` (inbound + status).
6. Before production: switch `WHATSAPP_MODE=production`, set `WHATSAPP_ALLOW_SESSION_TEXT=false`, use a production phone number id and secret name, enable the platform authorizer on `sendMessage`.

## Production checklist

- The secret `WHATSAPP_SECRET_NAME` exists and the Lambda role can `GetSecretValue` only on that secret.
- `WHATSAPP_ACCESS_TOKEN` is not in the template or the git history.
- `WHATSAPP_APP_SECRET` is present in that JSON secret before Meta webhook delivery is enabled.
- Downstream base URLs point at the deployed stage.
- Meta callback URL uses the deployed `/webhooks/whatsapp` route.
- Template names in the registry match approved Meta templates.
- DynamoDB point-in-time recovery and TTL on `expiresAt` are enabled.
- The inbound DLQ is alarmed.
- Marketing sends go through `OutboundMessageService` and require stored consent.
