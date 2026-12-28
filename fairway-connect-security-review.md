# connect.fairwayhw.com — Client-Side Security Review

Target: `https://connect.fairwayhw.com` (React/Vite SPA on S3 + CloudFront).
Backend API: `https://n6f411rbq8.execute-api.us-east-1.amazonaws.com/prd` (AWS API Gateway).
Auth: JWT bearer in `localStorage.token`, attached by an axios interceptor. Staff identity in `localStorage.staffUser`.
Context: PHI (sleep-study enrollments, final reports, referral/insurance docs); payments via Stripe. HIPAA bar.
Method: black-box + reading the production JS bundle. **Server-side items can't be tested without attacking prod — flagged "verify in code".**

Legend: **P0** now · **P1** soon · **P2** hardening.

---

## Reassurances (checked, not problems)
- **No secrets in the bundle.** No `sk_…`, AWS keys, or Google API keys found. Only the Stripe **publishable** key `pk_live_51T9n24…` — publishable keys are meant to be public; not a finding.
- **React escaping is in use.** No app-level `dangerouslySetInnerHTML` with dynamic data; the only hits are React internals. Reflected/stored XSS surface is low (but see CSP below for defense-in-depth).
- Transport is HTTPS via CloudFront.

## P0 — Broken object-level authorization (IDOR/BOLA) on PHI endpoints — [verify in code]
Every data call is authorized only by `Authorization: Bearer <token>`. The server must *also* verify the token's subject owns (or is staff authorized for) the object in the path. Highest-risk endpoints:
- [ ] `GET /fairway/enrollments/{id}/study/{studyId}/pdf/download`
- [ ] `GET /fairway/enrollments/{id}/study/{studyId}/referral-note/download`
- [ ] `GET /fairway/enrollments/{id}/study/{studyId}/finalreport-pdf/download`
- [ ] `GET /fairway/enrollments/{id}/enrollment/{e}/details`, `/physicianReview`
- [ ] `GET /fairway/{id}/enrollments/list`, `/metrics`
- [ ] `GET /staff/dashboard/users | devices | unknown-list`

Test: with a normal patient token, change `{id}`/`{studyId}` to another patient's and confirm the API returns 403, not the document. If downloads return presigned S3 URLs, the *authorization* must happen before the URL is minted.

## P0 — Staff authorization is server-only; client gating is cosmetic — [verify in code]
The staff route guard is `localStorage.getItem('staffUser')` presence (`L1` component) — trivially forged in devtools. The entire `/staff/*` and `/fairway/*` admin surface ships in the public bundle.
- [ ] Every `/staff/*` and privileged `/fairway/*` endpoint enforces role server-side (RBAC), independent of the SPA.
- [ ] Consider splitting the staff app to a separate origin/bundle so the admin API map and logic aren't handed to every visitor.

## P1 — JWT + PHI stored in `localStorage`
`token`, `staffUser`, and PHI payloads (`enrollmentQuestionsPayload`, `completeEnrollmentPayload`, `completeEnrollmentResponse`, `enrollmentBillingMethod`, `setUpPaymentIntent…`, `qrReferralPrefill…`) are all in `localStorage`.
- [ ] Any XSS (or a compromised third-party script) reads the token and PHI directly. Move the session to an `HttpOnly`, `Secure`, `SameSite` cookie; keep token TTL short.
- [ ] Clear all PHI/enrollment keys on logout and on completion; don't persist questionnaire answers longer than needed (shared-computer exposure).

## P1 — Missing security headers (CloudFront/S3)
The document response carries **no** CSP, `X-Frame-Options`/`frame-ancestors`, `Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy`, or `Permissions-Policy`. Add a CloudFront response-headers policy:
- [ ] **CSP** — biggest win; constrains XSS and the third-party scripts. Allowlist self, Stripe, Chatbase, fonts, youtube-nocookie.
- [ ] **Referrer-Policy: no-referrer** (or strict-origin) — stop PHI-bearing URLs leaking to Stripe/Chatbase/etc. via `Referer`.
- [ ] **HSTS** (long max-age, includeSubDomains, preload).
- [ ] **X-Content-Type-Options: nosniff**, **X-Frame-Options: DENY** / `frame-ancestors 'none'` (clickjacking), **Permissions-Policy** to drop unused features.

## P1 — Third-party scripts on PHI pages
Chatbase (`embed.min.js`, loaded twice) and Stripe.js run in the page origin and can read `localStorage` and the DOM.
- [ ] Confirm a BAA covers Chatbase, or remove it from authenticated/PHI pages; ensure no PHI is sent to the bot.
- [ ] Prefer isolating the chat widget in an iframe; dedupe the double include.
- [ ] Pin/monitor third-party scripts (SRI where possible) — a compromise of either = token + PHI theft.

## P1/P2 — Referral upload-url / QR intake — [verify in code]
`POST /fairway/referral/upload-url` ({studyId, isQRCode, fileName, contentType}) returns a presigned S3 URL; `isQRCode` defaults true, implying an unauthenticated QR intake path.
- [ ] Authenticate or strongly rate-limit this endpoint; don't let it be an open file-upload oracle.
- [ ] Server sets the S3 key (don't trust client `fileName` → path traversal / overwrite); enforce `contentType` allowlist and a max size/short expiry on the presigned PUT.

## P2 — API error/response hygiene — [verify in code]
- [ ] Client surfaces `e.response.data.error.message`; ensure the API returns generic messages (no stack traces / internals).
- [ ] Confirm API Gateway CORS is not `Access-Control-Allow-Origin: *` together with credentials; allowlist the SPA origin.

---

## Endpoint inventory (from the bundle, for the server-side audit)
`/fairway/auth/login` · `/staff/login` · `/staff/dashboard[/users|/devices|/unknown-list]` ·
`/fairway/enrollments` · `/fairway/enrollments/status` · `/fairway/enrollments/tracking` ·
`/fairway/{id}/enrollments/list` · `/metrics` · `/fairway/enrollments/{id}/enrollment/{e}/details` ·
`/fairway/enrollments/{id}/physicianReview` · `/fairway/enrollments/{id}/study/{s}/complete` · `/confirm-payment` ·
`/fairway/enrollments/{id}/study/{s}/{pdf|referral-note|finalreport-pdf}/download` ·
`/fairway/payments/setup-intent` · `/fairway/payments/payment-method` · `/post-consult/payment` ·
`/fairway/referral/upload-url` · `/fairway/referral/confirm` · `/fairway/returns/initiate`

**Priority order:** P0 object-level authz on PHI downloads + staff RBAC → P1 token/PHI storage → P1 headers (CSP/Referrer) → P1 third-party scripts → P1/P2 referral upload → P2 error/CORS hygiene.
