# Fairway Health — Security Remediation Checklist

Target: Google Apps Script web app (`/macros/s/AKfycbx…/exec`) — "The Fairway Health App".
Context: invite-only, passwordless email-OTP; collects PHI (bladder/pelvic symptom data); claims HIPAA coverage.
Review type: black-box (UI + `google.script.run` RPC traffic). Server `.gs` source not readable — items tagged **[verify in code]** must be checked against your source.

Legend: **P0** fix now · **P1** soon · **P2** hardening.

---

## P0 — Authorization on every server function  [verify in code]
The deployment answers anonymous requests, and the browser bootstrap ships `{"staff":false,"patients":[]}`. In Apps Script **every `google.script.run`-callable function is directly invokable by anyone who can POST to `/callback`**, regardless of the UI. Client-side gating is not security.

- [ ] Every server function re-derives the caller identity **server-side** (your own signed session token, not a client-supplied value) before doing anything.
- [ ] Every function that returns or mutates patient data re-checks **role** (patient vs staff) server-side. Never trust the `staff` flag or any field from the client.
- [ ] `patients` / check-in / diary / LUTS data is returned **only after** an identity + role check — never in the pre-auth bootstrap.
- [ ] A patient can only read/write **their own** records (enforce `record.ownerEmail === session.email` on every read and write — no "id passed from client" trust).
- [ ] Audit staff-only functions (e.g. `getPatients`, anything listing people) — confirm a non-staff session is rejected.
- [ ] Confirm the deployment access level is intentional. If anonymous access isn't required for the marketing page, set "Access: Anyone with Google account" or split marketing (public) from the app (authenticated).

## P0 — Account / patient enumeration on sign-in
`requestCode` returns different responses for enrolled vs non-enrolled emails:
`security.test@example.com` → *"this email isn't on the list yet."*

- [ ] Return one identical generic response for all emails: *"If your email is on the invite list, we've sent a code."*
- [ ] Same uniform response/timing on the **verify code** step (don't reveal "unknown email" vs "wrong code").
- [ ] Avoid timing side-channels (don't branch early for unknown emails before the response).

## P1 — Error handling leaks server internals
RPC error exposed internal frames: `requestCode`, `withLock_`, raw `ScriptError`.

- [ ] Wrap each RPC handler in try/catch; log the real error server-side; return a generic client message.
- [ ] Never `throw` raw `Error`/stack across `google.script.run` to the browser.

## P0/P1 — OTP (passwordless) hardening  [verify in code]
6-digit code = 10^6 space; weak without controls.

- [ ] **Verify lockout**: cap failed attempts per code/email (e.g. 5), then invalidate. (Without this, brute-forceable.)
- [ ] **Expiry**: codes valid ~5–10 min only.
- [ ] **Single-use**: consume the code on first successful verify.
- [ ] **Constant-time compare** of submitted vs stored code.
- [ ] **Rate-limit `requestCode`** per email + per IP (prevents email-bombing invited users and enumeration spraying).
- [ ] Generate codes with a CSPRNG, not `Math.random()`.
- [ ] Add a bot check (CAPTCHA / proof-of-work) on code request if abuse is a concern.
- [ ] Bind the session issued after verify to a server-side token with a sane TTL; invalidate on sign-out.

## P2 — Minimize the anonymous bootstrap
Pre-auth payload exposes program/pricing, beta version, internal contact `rlf@fairwayventuresgroup.com`.

- [ ] Confirm nothing sensitive (no PHI, no user lists) is ever in the pre-auth bootstrap.
- [ ] Move internal contact addresses out of client payloads where avoidable.

## P2 — General
- [ ] Log auth events (code requests, failures, staff actions) for the HIPAA audit trail; store logs where only authorized staff can read them.
- [ ] Document a data-deletion path (terms promise deletion on request) and confirm it's access-controlled.
- [ ] Re-check `LockService` usage (`withLock_`) actually guards against race conditions on code issue/verify and record writes.

---

## RPC review — `enrollPatient` (captured `/callback` call)
Observed call: `enrollPatient([{"token":"<app session token>"},{"firstName","track","plan","consent","answers":[…]}])`.
Transport/CSRF is handled by Google (same-origin, time-bound URL token, TLS) — fine. All risk is in the token handling and the client-supplied fields.

**Session token (passed as an RPC argument) — [P0, verify in code]**
- [ ] Client storage: not in `localStorage` (XSS-stealable). Prefer `HttpOnly` cookie or short-TTL `sessionStorage`.
- [ ] At rest: store a **hash** of the token server-side, never the raw value (so a Sheet/DB leak doesn't yield live sessions).
- [ ] No logging of request args (Apps Script transcripts + `console.log`/`Logger.log` capture the token).
- [ ] CSPRNG-generated; has expiry, rotation, and server-side revocation on sign-out.
- [ ] Consider device/IP binding so a leaked token isn't instant account takeover.

**Mass assignment — all body fields are attacker-controlled — [P0/P1, verify in code]**
- [ ] `plan` — never trust for billing; validate against allowed tiers and re-price server-side.
- [ ] `consent` — record server-side with server timestamp + terms version (`beta-2026-12-17`), not as a client boolean.
- [ ] `track` / `firstName` / `answers` — whitelist values, enforce lengths/ranges before writing to the sheet.

**Integrity — [P0/P1, verify in code]**
- [ ] Identity derived from the token only; no client-supplied email/patientId trusted (applies to `enrollPatient` and every sibling: `saveCheckin`, `getPatient`, diary reads → test IDOR).
- [ ] Idempotency: re-enrolling with the same token must not duplicate/overwrite records.
- [ ] Rate-limit writes per token/IP.

## Client source review (userCodeAppPanel bundle)
The served HTML/JS is all client-side; `MODE`, `BOOT.staff`, `gate()`, `auth()` and the red-flag checks are advisory only. The server must enforce everything below.

**Full server API is enumerated + web-callable — [P0]**
`goog.script.init` lists every function; any `/callback` POST can call any of them. Move privileged ones off the web surface (separate script / hard server-side admin check), not just out of the UI:
- [ ] `authorizeEmail` — lock to an authenticated admin; if open, attackers self-invite and defeat invite-only.
- [ ] `setup`, `seedTriggerDemo` — install/seed routines must not be web-callable.
- [ ] `backupNightly`, `installBackupTrigger` — backup/trigger mgmt must not be web-callable (may export all data).
- [ ] `onEdit` — Sheets trigger, should not be a public endpoint.
- [ ] Confirm every remaining callable has its own server-side authz (none relies on the UI not calling it).

**Staff mode has no credential — [P0, likely critical]**
`auth()` returns `{ staffPid: PID }` (a dropdown id, no token) for staff, and the staff-demo enroll sends `{}`.
- [ ] Server must require a verified staff identity (Google identity / staff token) on every staff call; never trust `staffPid` or empty auth as the selector.
- [ ] Test IDOR: `getPatientState({staffPid:"<id>"})` with id enumeration must be rejected for non-staff.
- [ ] `getBootstrap` returns `BOOT.patients` (roster) only after a server-side staff check.

**Token storage — [P1, confirmed]**
- [ ] `store()` puts the session token in `localStorage` (XSS-stealable) — move to HttpOnly cookie or short-TTL sessionStorage.

**DOM sinks — [P2]**
- [ ] Rendering uses `textContent` (good). But server values flow into `href` (`STATE.consult.url`, quiz `A.url`) — validate scheme server-side (https only) to block `javascript:`/`data:`.
- [ ] Lesson videos embed Drive file IDs — confirm those Drive files are NOT "anyone with the link"; IDs are visible to every user.

**Contact form `sendContactQuestion` — [P1]**
- [ ] Keep honeypot (`website`) check server-side; add rate limit / CAPTCHA.
- [ ] Sanitize name/email before any mail header (prevent header injection); treat body as untrusted.

## Secret hygiene (process)
- [ ] Never share raw request captures — they carry live Google account cookies (`SID`, `__Secure-1PSID`, …) and the app token. Rotate (Google "sign out of all sessions") if a capture leaked; redact cookies + token before sharing curls.

## Function-to-fix map (confirm names in your source)
| Function (observed/likely) | Apply |
|---|---|
| `requestCode` | uniform response (enum), rate limit, generic errors, CSPRNG code |
| verify-code fn (e.g. `verifyCode`) | lockout, expiry, single-use, constant-time compare, uniform response |
| bootstrap/`doGet` init | no PHI/role-trust pre-auth; derive `staff` server-side |
| patient-data fns (e.g. `getPatients`, check-in/diary save) | server-side identity + role + ownership checks |
| `withLock_` | confirm it guards issue/verify/write races |
| `enrollPatient` | token hashing/storage/logging; validate `plan`/`consent`/`track`/`answers`; identity from token; idempotency |
| `getPatientState` / `submitDiary` / `submitCheckIn` / `completeLesson` / `submitQuestionnaire` / `logUrgeTool` / `confirmTriggers` / `askQuestion` | reject `staffPid`/empty auth without verified staff identity; owner-only for token callers |
| `authorizeEmail`, `setup`, `seedTriggerDemo`, `backupNightly`, `installBackupTrigger`, `onEdit` | remove from web-callable surface or hard admin-only server check |
| `getBootstrap` | roster (`patients`) only after server-side staff check |
| `sendContactQuestion` | server-side honeypot + rate limit + mail-header sanitization |

**Priorities in order:** P0 lock down privileged functions + staff authz → P0 authz/IDOR on every patient RPC → P0 enumeration → P0/P1 OTP hardening → P1 contact-form + token storage → P1 error leakage → P2 DOM sinks, Drive ACLs, bootstrap.
