# Phase 8.4 — Partner Mobile App V2 backend gaps: implementation handover and deployment readiness

| | |
|---|---|
| Repository | `beauty-on-wheels-apis`, branch `code-gen`, assessed from `4ce219df` |
| Mobile reference | `beauty-on-wheels-mobile` `dev-v2` `0f8674d` (read only, not modified) |
| State | **Implemented locally. Not committed, not pushed, not deployed.** No shared DEV data was created or changed. |
| Verdict | **Ready for review and a DEV deployment decision**, subject to the release blockers in §R. |

Nothing in this document is deployed. Every endpoint below is "local only" until an approved deployment runs.

---

## A. Executive summary

Seventeen of the nineteen Phase 8.3 gaps are closed in code with tests. The other two (G-16 and G-18/G-19) are deferred as agreed in the brief.

| Gap | Outcome |
|---|---|
| G-01 staff visit authorization | Closed. One server-side authorizer for start, complete, miss and read; body crew ids ignored; writes fenced on visit version; replays re-authorize. |
| G-02 staff availability | Closed. New Availability entity and staff/manager routes, plus the BFF planning availability tab. `notConfirmed` is derived, never stored. |
| G-03 reassign / reschedule | Closed for V2 visits. Idempotent saga with fencing, compensation and a recovery sweep. |
| G-04 / G-05 V2 facts and allowed actions | Closed. `capacityEngine`, `entitlementStatus`, `allocatedCrewId` and `allowedActions` with camelCase reason codes. Unpaid renewal visits cannot be executed. |
| G-06 inventory readiness | Closed. Availability readiness evaluation, exposed through the BFF with no fabricated zeros. |
| G-07 manager home | Closed. `operations.capacityReadiness` and `operations.staffAvailability` added to the deployed BFF home. |
| G-08 planning capacity | Closed. Planning capacity is in crew minutes from Availability V2; the old figure is relabelled as a legacy visit limit. |
| G-09 platform terms | Closed (mechanism). Versioned acceptance with an audit row. **No terms are published yet** — the legal owner must supply version, URL and hash. |
| G-10 staff reactivation | Closed. Same record reactivated; crews never restored automatically. |
| G-11 / G-12 specs and contracts | Closed for every Phase 8.4 route and the undocumented routes the Partner app uses. Contract tests pin enum values to runtime constants. |
| G-13 schedule ownership | Closed (documentation). Operational schedule = commitment terms plus capacity change requests. |
| G-14 assignment history | Closed. Paged read of the immutable assignment-history rows. |
| G-15 backend-driven onboarding | Closed. `operationalRequirements` on GET onboarding. |
| G-17 missed-visit reason and evidence | Closed. Reason enum, notes and evidence keys on `POST …/miss`. |
| G-16, G-18, G-19 | Deferred (brief §deferred). |

---

## B. Gap traceability

| Gap | Code (main files) | Tests |
|---|---|---|
| G-01 | Booking `auth/staff-visit-access.ts`, `services/staff-assigned-work.service.ts`, `services/visit-completion.service.ts`, `services/package-visits.service.ts` | `staff-visit-security.spec.ts`, `staff-assigned-work.service.spec.ts` |
| G-02 | Availability `staff-availability/*`, `handlers/staff-availability.ts`; BFF `manager-planning.service.ts`, `availability-internal.client.ts` | `staff-availability.service.spec.ts` (P84-S01..S11), `vendor-roster.client.spec.ts`, BFF planning G-02 block |
| G-03 | Booking `services/visit-transfer.service.ts`, `repositories/visit-transfers.repository.ts`, `handlers/visit-transfers.ts`; Availability `allocation-transfer.service.ts` | `visit-transfer.flow.spec.ts` (P84-B01..B10), `allocation-transfer.flow.spec.ts` (P84-T01..T05) |
| G-04 / G-05 | Booking `domain/visit-eligibility.ts`, `domain/vendor-package-visits.ts`, `domain/staff-assigned-work.ts`, `services/partner-manager-read.service.ts` | `vendor-package-visits.spec.ts`, `partner-manager-read.service.spec.ts`, `staff-assigned-work.service.spec.ts` |
| G-06 | Availability `capacity-inventory/domain/capacity-readiness.ts`, `capacity-query.service.ts#getVendorReadiness`; BFF `features/capacity-readiness/*` | `capacity-readiness.flow.spec.ts` (P84-R01..R04), BFF `capacity-readiness.service.spec.ts` |
| G-07 | BFF `features/vendor-home/*`, `handlers/manager-home.handler.ts` | `vendor-home.service.spec.ts` G-07 block |
| G-08 | BFF `features/manager-shared.ts#crewMinuteCapacity`, planning service | planning G-08 block |
| G-09 | Vendor `domain/platform-terms.ts`, `services/vendors.service.ts`, `handlers/vendorsHandler.ts#handleVendorConfirmations` | `platform-terms.service.spec.ts` (P84-G09-01..06) |
| G-10 | Vendor `repositories/staff.repository.ts#reactivateStaff`, `services/staff.service.ts#reactivatevendorstaff`, `handlers/staff-handler.ts#handleStaffLifecycle` | `staff.service.spec.ts` G-10 block, `staff.repository.spec.ts` |
| G-11 / G-12 | `serverless.yml` docs (vendor, booking, availability, partner-bff, identity-v1); regenerated `api-spec/OpenAPI/*` and `api-spec/Postman/*` | `phase84-contract.spec.ts` in Vendor, Availability and Booking |
| G-13 | Vendor `serverless.yml` operating-hours and community-schedule descriptions | — (documentation) |
| G-14 | Booking assignment-history route | `visit-transfer.flow.spec.ts` |
| G-15 | Vendor `domain/operational-requirements.ts`, `services/onboarding.service.ts` | `operational-requirements.spec.ts` (P84-G15-01..06) |
| G-17 | Booking `schemas/visit-completion.schema.ts#MissVisitSchema`, evidence phase `MISSED` | `staff-visit-security.spec.ts`, `package-visits.service.spec.ts` |

---

## C. Endpoint table (all local only — none deployed)

| Service | Method and path | Caller | Gap | Notes |
|---|---|---|---|---|
| Booking | `POST /vendors/{vendorId}/package-visits/{visitId}/reassign` | Owner / manager | G-03 | Header `Idempotency-Key`; body `{ crewId }` |
| Booking | `POST /vendors/{vendorId}/package-visits/{visitId}/reschedule` | Owner / manager | G-03 | Header `Idempotency-Key`; body `{ date, crewId? }` |
| Booking | `GET /vendors/{vendorId}/package-visits/{visitId}/transfers/{operationId}` | Owner / manager | G-03 | Poll a non-terminal operation |
| Booking | `GET /vendors/{vendorId}/package-visits/{visitId}/eligible-crews` | Owner / manager | G-03 | Advisory; `reasonCode` camelCase |
| Booking | `GET /vendors/{vendorId}/package-visits/{visitId}/assignment-history` | Owner / manager | G-14 | Paged |
| Availability | `GET /staff/me/availability?fromDate&toDate` | Active staff | G-02 | Max 31 days |
| Availability | `GET /staff/me/availability/{date}` | Active staff | G-02 | No record → `notConfirmed` |
| Availability | `PUT /staff/me/availability/{date}` | Active staff | G-02 | Body `{ status, reason?, note?, expectedRevision? }`; today … +14 days |
| Availability | `GET /vendors/{vendorId}/staff-availability?fromDate&toDate` | Owner / admin | G-02 | Roster-merged; unknown roster → `summary.notConfirmed: null` |
| Partner BFF | `GET /partner/{vendorId}/capacity-readiness` | Owner, `communities:manage`, admin | G-06 | `schemaVersion: "1.0"` |
| Partner BFF | `GET /partner/{vendorId}/manager/planning?tab=availability` (existing) | Owner / admin | G-02, G-08 | Adds `staffAvailability`; capacity now in minutes |
| Partner BFF | `GET /partner/{vendorId}/manager/home` (existing) | Owner / admin | G-07 | Adds `operations` |
| Vendor | `GET /vendors/{vendorId}/platform-terms` | Owner / admin | G-09 | `notConfigured` until terms are published |
| Vendor | `POST /vendors/{vendorId}/platform-terms/acceptance` | Owner only | G-09 | Body `{ version, documentSha256? }` |
| Vendor | `POST /vendors/{vendorId}/staff/{staffId}/reactivate` | Owner, admin, `staff:manage` | G-10 | `crewMembershipRestored: false` |
| Vendor | `GET /vendors/{vendorId}/onboarding` (existing) | Owner / admin | G-15 | Adds `operationalRequirements` |
| Vendor | `GET /vendors/me` (existing) | Authenticated | G-09 | Owners get `platformTerms`; new `nextAction` `ACCEPT_PLATFORM_TERMS` (only when enforced) |

IAM-only internal Lambdas added (no HTTP): Availability `transferReservationAllocation`, `listAllocationTransferTargets`, `getVendorStaffAvailability`, `getVendorCapacityReadiness`.

---

## D. Design decisions

1. **Server-trusted staff identity (G-01).** The acting staff member and crew come from Vendor operational access plus the visit's stored assignment. Body crew ids are ignored. Each write is conditioned on the visit version read during authorization, so a reassignment between check and write fails closed (409 `CREW_ASSIGNMENT_CHANGED`). Replays of an idempotent completion re-run authorization. Vendor or crew lookup outages return 502/503, never 403.
2. **`notConfirmed` is derived (G-02).** Only explicit declarations are stored. There are no scans, no pre-created rows and no automatic cancellation of committed or sold capacity.
3. **Unknown is never zero (G-02, G-06, G-07, G-08).** A roster, readiness or capacity outage yields `null`, `UNAVAILABLE` or an `unavailableSections` entry. When obligations are `notReconciled`, sold minutes of 0 do not prove zero demand.
4. **Saga over distributed transaction (G-03).** Booking fences the visit, Availability moves the allocation atomically, then Booking applies the visit change. A recovery sweep in `recoverPlanCheckouts` completes or compensates stuck operations; exhausted retries park at `reconciliationRequired` with the visit still fenced.
5. **Legal content is never generated (G-09).** Vendor stores only which published version the owner accepted, when and by whom, plus an immutable `PLATFORM_TERMS_ACCEPTANCE#{version}` audit row. The document lives at an external https URL with an optional SHA-256. Enforcement defaults to `advisory`; `required` only takes effect when a valid version is configured.
6. **No automatic crew restore (G-10).** Reactivation re-takes the per-vendor phone lock and the one-active-vendor membership lock, and returns `crewMembershipRestored: false`.
7. **CloudFormation budget.** New Vendor routes are events on existing functions (`acceptvendordetails`, `deactivatevendorstaff`). This adds methods but no Lambda permissions.

### Deviation from the brief, recorded deliberately

The brief wrote availability values as `AVAILABLE` / `UNAVAILABLE` / `NOT_CONFIRMED`. The platform wire-format rule requires camelCase enum values, so the implementation uses `available` / `unavailable` / `notConfirmed`. The OpenAPI and contract tests pin these values.

---

## E. Behaviour changes existing clients must handle

| Change | Who is affected | Action |
|---|---|---|
| Plan-route completion by non-manager staff now requires an assigned crew (409 `VISIT_UNASSIGNED`) | Staff completing unassigned legacy plan visits | Assign a crew first |
| Planning `capacityUnit` changes from `THIRTY_MINUTE_SLOT` to `legacyVisitLimit`; `effectiveOperationalCapacity` is in minutes from Availability V2 | Partner planning screen | Read the minute fields; treat the visit limit as advisory |
| Planning `datedAvailabilityConfirmation` shape changed (crew-day confirmation counts) | Partner planning availability tab | Use the published schema |
| Home response gains `operations` and new `unavailableSections` values | Partner home | Additive; show "—" for null sections |
| `GET /vendors/me` can return `ACCEPT_PLATFORM_TERMS` | Partner first-login routing | Additive; only when terms are published and enforced |
| Customer visit responses strip `missedNotes`, `missedEvidenceKeys`, `missedBy`, `pendingTransfer` | Customer app | None (internal fields) |

---

## F. Data model additions (single-table, no migration)

| Service | Item | Keys |
|---|---|---|
| Availability | Staff availability day | `PK STAFF_AVAILABILITY#VENDOR#{v}#STAFF#{s}`, `SK DATE#{date}`, `GSI1PK STAFF_AVAILABILITY#VENDOR#{v}`, `GSI1SK DATE#{date}#STAFF#{s}` |
| Availability | Staff availability history | Same PK, `SK HISTORY#{date}#{revision:06}` |
| Booking | Visit transfer operation | `PK VISIT_TRANSFER#{operationId}`, `SK OPERATION`, GSI2 recovery index |
| Vendor | Platform terms acceptance | `PK VENDOR#{v}`, `SK PLATFORM_TERMS_ACCEPTANCE#{version}` |
| Vendor | Vendor profile | New attributes `platformTermsAcceptedVersion`, `platformTermsAcceptedAt`, `platformTermsAcceptedBy` |

All new attributes and enum values are camelCase. PascalCase appears only in `entityType`.

---

## G. Error codes introduced

| Service | Code | Status |
|---|---|---|
| Booking | `STAFF_ACCESS_REQUIRED`, `CREW_MEMBERSHIP_REQUIRED` | 403 |
| Booking | `VISIT_UNASSIGNED`, `CREW_ASSIGNMENT_CHANGED`, `TRANSFER_IN_PROGRESS`, `VISIT_CHANGED`, `VISIT_FENCE_LOST`, `VISIT_NOT_SCHEDULED`, `RESCHEDULE_DATE_NOT_ALLOWED`, `CREW_TOO_SMALL`, `IDEMPOTENCY_KEY_REUSED`, `ALLOCATION_TRANSFER_NOT_REQUIRED` | 409 |
| Booking | `VISIT_NOT_FOUND`, `TRANSFER_NOT_FOUND`, `CREW_NOT_FOUND` | 404 |
| Booking | `CAPACITY_OUTCOME_UNKNOWN`, `VISIT_ALLOCATION_UNKNOWN` | 502/503 |
| Availability | `STAFF_ACCESS_REQUIRED`, `STAFF_INACTIVE` | 403 |
| Availability | `AVAILABILITY_DATE_NOT_EDITABLE` | 422 |
| Availability | `AVAILABILITY_REVISION_CONFLICT` (with `currentRevision`) | 409 |
| Vendor | `PLATFORM_TERMS_NOT_CONFIGURED`, `PLATFORM_TERMS_VERSION_MISMATCH` (with `currentVersion`) | 409 |
| Vendor | `STAFF_PHONE_IN_USE`, `STAFF_ACTIVE_ELSEWHERE` | 409 |
| BFF | `DEPENDENCY_UNAVAILABLE` | 502 |

Allowed-action reason codes (camelCase): `visitTerminal`, `visitNotScheduled`, `visitNotStarted`, `visitInProgress`, `visitBlocked`, `visitUnassigned`, `visitAlreadyAssigned`, `notAssignedToActor`, `permissionRequired`, `entitlementUnpaid`, `entitlementReleased`, `windowNotElapsed`, `windowClockUnknown`, `transferPending`.

Missed-visit reasons: `customerUnavailable`, `vehicleNotFound`, `accessDenied`, `weather`, `crewUnavailable`, `other` (notes required for `other`).

---

## H. Security review

| Check | Result |
|---|---|
| Body-supplied identity ignored | Staff crew, vendor and staff ids come from server records (G-01, G-02). |
| Replay cannot bypass authorization | Idempotent replays re-authorize before returning a stored result. |
| Fail closed | Dependency outages map to 502/503; no default-allow. |
| Owner-only legal acceptance | Admins can read terms status but cannot accept on a vendor's behalf. |
| Staff privacy | A staff caller never triggers reads of colleagues' availability (planning waits for Booking authorization first). |
| IAM | Each new invoke permission names an exact function ARN; no wildcards added. |
| Logging | No OTPs, tokens, phone numbers or payment data are logged by new code. The new staff-visit, visit-transfer, staff-availability and roster loggers use `redactPII`. |
| Snyk | Not run — disabled for this repository by workspace rule. |

---

## I. Test evidence

Full suites, run locally on 2026-12-23 (`tmp/phase84/run-suites.sh`, DynamoDB Local mode), compared failure by failure with the pre-change baseline (`tmp/phase84/baseline`):

| Suite | Baseline passed / total | Now passed / total | New failures | Fixed |
|---|---|---|---|---|
| Availability | 375 / 375 | 408 / 408 | 0 | 0 |
| Booking | 417 / 417 | 464 / 464 | 0 | 0 |
| Partner BFF | 60 / 60 | 74 / 74 | 0 | 0 |
| Vendor | 455 / 570 | 486 / 601 | 0 | 0 |
| Service Catalog | 194 / 194 | 194 / 194 | 0 | 0 |
| Event platform | 179 / 181 | 179 / 181 | 0 | 0 |

The 115 Vendor failures and the 2 event-platform failures (plus 1 suite load error) are the identical pre-existing set; none involve Phase 8.4 code. No tests were skipped.

Type checking (compared with the saved baseline at `tmp/phase84/baseline`):

| Service | Baseline errors | Now | New |
|---|---|---|---|
| Vendor | 26 | 21 | 0 |
| Booking | 23 | 21 | 0 |
| Availability | 3 | 3 | 0 |
| Partner BFF | 0 | 0 | 0 |

Lint: no ESLint errors on any line added in Phase 8.4. Remaining errors in touched files are on pre-existing lines.

DynamoDB-backed flow specs ran against DynamoDB Local (`localhost:8765`), not AWS.

---

## J. End-to-end scenarios (for DEV verification after deployment)

| # | Scenario | Expected |
|---|---|---|
| E1 | Staff on crew A starts a visit assigned to crew B | 403 `CREW_MEMBERSHIP_REQUIRED` |
| E2 | Manager reassigns while staff is completing | Exactly one wins; the other gets 409 |
| E3 | Staff declares unavailable tomorrow; manager opens planning availability tab | Staff shows `unavailable`; others `notConfirmed`; no capacity changes |
| E4 | Reassign V2 visit to crew C with the same `Idempotency-Key` twice | One operation, same `operationId` |
| E5 | Unpaid renewal visit appears for staff | Not executable; `allowedActions.start.reasonCode = entitlementUnpaid` |
| E6 | Vendor with no pools opens capacity readiness | `notConfigured`, `noPools` |
| E7 | Reactivate a deactivated staff member whose phone is now used | 409 `STAFF_PHONE_IN_USE` |
| E8 | Terms published and enforced, owner logs in | `nextAction ACCEPT_PLATFORM_TERMS` until acceptance |
| E9 | Staff marks a visit missed with reason `other` and no notes | 400 |

---

## K. Invariants

1. Sold capacity is never moved without a confirmed Availability transfer.
2. A fenced visit accepts no start, complete, miss, assign or reschedule.
3. Staff availability never changes commitments, pools or reservations.
4. `notConfirmed` is never persisted.
5. Unknown counts are `null`, never `0`.
6. Platform terms acceptance always names a version that was published at acceptance time.
7. Reactivation never adds a staff member to a crew.

---

## L. Infrastructure review (local `serverless package`, no deploy)

Packaging used profile `carish-new`, verified as account `338460632523` (the dev account referenced by this repository). Nothing was uploaded.

| Stack | Resources (limit 500) | Phase 8.4 delta |
|---|---|---|
| Vendor root | 303 | +4 (two methods plus CORS OPTIONS; reactivate was already counted in the 299 starting point) |
| Vendor API nested | 95 | +2 path resources |
| Vendor Permissions nested | 99 | 0 (no new Lambda functions) |
| Availability (single stack) | 357 | Packaged successfully |
| Booking (single stack) | **490** | About +20: one new function `packagevisitoperations` (function, log group, permission), 6 path resources, 11 methods including CORS OPTIONS. **Only 10 resources of headroom remain.** |
| Partner BFF (single stack) | 46 | +1 function (`capacityReadiness`) with its route |

The earlier note that Vendor was at the 500-resource ceiling is out of date: split stacks keep the root at 303.

New environment variables:
- Availability: `VENDOR_SCHEDULING_CREWS_FUNCTION`, `STAFF_AVAILABILITY_MAX_FUTURE_DAYS` (14), `STAFF_AVAILABILITY_MAX_RANGE_DAYS` (31).
- BFF: `AVAILABILITY_CAPACITY_READINESS_FUNCTION`, `AVAILABILITY_STAFF_AVAILABILITY_FUNCTION`, `AVAILABILITY_INTERNAL_TIMEOUT_MS`.
- Vendor: `PLATFORM_TERMS_CURRENT_VERSION`, `PLATFORM_TERMS_DOCUMENT_URL`, `PLATFORM_TERMS_DOCUMENT_SHA256`, `PLATFORM_TERMS_EFFECTIVE_FROM`, `PLATFORM_TERMS_ENFORCEMENT`. All default to empty / `advisory`.

Deployment order: **Availability → Vendor → Booking → Partner BFF.** Booking and the BFF invoke the new Availability internal functions, so Availability must be deployed first.

---

## M. Observability

New structured log events include `visit_transfer_*` (start, compensation, recovery), `accept_platform_terms_success`, `reactivatevendorstaff_success`, `staff_availability_declared` (status only; the free-text note is never logged) and `staff_availability_roster_unavailable`. Booking emits the `STAFF_AUTHORIZATION_DENIED` checkout metric on every staff denial; the denial code is in the structured log. Recommended alarms after deployment: operations parked at `reconciliationRequired`, and the `DEPENDENCY_UNAVAILABLE` rate on the BFF.

---

## N. OpenAPI and Postman (G-11, G-12)

Regenerated locally from `serverless.yml` for Identity, Vendor, Availability, Booking and Partner BFF (`scripts/deploy-and-export-api-specs.sh` without `--deploy`; nothing synced to S3 or Postman cloud).

| Service | Operations before → after |
|---|---|
| Vendor | 88 → 94 |
| Availability | 16 → 20 |
| Booking | 64 → 73 |
| Partner BFF | 5 → 6 |
| Identity | 16 → 17 |

Newly documented existing routes the Partner app uses: `GET /vendors/{vendorId}/booking-readiness`, `GET /vendors/staff/me`, `PUT /vendors/{vendorId}/communities/{communityId}/schedule`, `GET|POST /customer-plans/{planId}/visits/{visitId}/review`, `GET …/proof`, `GET /identity/me/provisioning-status`.

Some unchanged Vendor and Booking paths also differ in the regenerated files, because the committed specs had drifted behind `serverless.yml` before this phase.

Intentionally still undocumented: `POST /payments/razorpay/webhook` (external callback), `GET /communities` (Vendor), and the legacy Availability `community-visit*` routes (decommissioning is out of scope).

---

## O. Mobile handover (`beauty-on-wheels-mobile`, not modified)

| Mobile gate | Switch on when | Contract |
|---|---|---|
| `STAFF_GAPS.nextDayAvailability`, `MANAGER_GAPS.recordAvailability` | Availability deployed to DEV | `GET/PUT /staff/me/availability/{date}`; values `available`, `unavailable`, `notConfirmed` |
| Reassign / reschedule actions | Booking deployed | Send `Idempotency-Key`; poll `transfers/{operationId}` while `fenced` or `replacementConfirmed` |
| Crew pre-selection | Booking deployed | `allocatedCrewId`, `allowedActions.*.reasonCode` |
| Capacity board readiness | BFF and Availability deployed | `GET /partner/{vendorId}/capacity-readiness`; show "—" for null |
| Home tiles | BFF deployed | `operations.*`, `meta.unavailableSections` |
| Planning capacity copy | BFF deployed | Stop labelling `THIRTY_MINUTE_SLOT`; use `effectiveOperationalCapacity` minutes |
| Onboarding | Vendor deployed | Render `operationalRequirements` instead of deriving locally |
| First-login terms | Legal publishes terms | `GET /vendors/{vendorId}/platform-terms`, `POST …/acceptance` |
| Staff edit → reactivate | Vendor deployed | `POST …/reactivate`; tell the manager crews are not restored |
| Missed visit sheet | Booking deployed | `reason` enum, `notes` (required for `other`), up to 5 `evidenceObjectKeys` from upload-url phase `MISSED` |
| Error copy | — | Add the codes in §G to `vendor/error-codes.ts` |

---

## P. Deferred (not started)

G-16 (checklist contract), G-18, G-19 (shift check-in, supplies, bay guide), phone-number change, cross-vendor staff transfer, advanced workforce management, and legacy decommissioning.

---

## Q. Residual risks

1. **Provisioning re-send deduplication.** Reactivating an unprovisioned staff member re-publishes the provisioning request with the existing fixed idempotency key. Neither Identity nor Vendor configures `IDEMPOTENCY_TABLE` today. If a persistent consumer idempotency store (24-hour TTL) is enabled later, a re-send inside that window could be dropped, leaving the staff row visibly `PENDING`.
2. **Pre-existing failing suites.** The Vendor suite already had 115 failing tests at baseline (onboarding, vendors service and others). New Vendor behaviour is covered by dedicated new specs rather than by those broken suites.
3. **Deactivation does not touch Identity (pre-existing).** The Cognito user and its BUDDY role survive deactivation. Access is still denied, because every partner route resolves Vendor operational access and needs an ACTIVE membership. Reactivation therefore reuses the same login. Revoking roles on deactivation is a separate Identity change.
4. **Assignment-history event values** (`INITIALIZED`, `ASSIGNED`, `REASSIGNED`, `UNASSIGNED`) are SCREAMING case. They pre-date Phase 8.4 and are persisted, so they stay as a documented legacy exception.

---

## R. Release blockers and decisions needed

1. **`PATCH /vendors/{vendorId}/operational-status` is commented out in Vendor `serverless.yml` at `HEAD`.** The Phase 8.3 handover says the mobile app calls it. If DEV currently serves it from an earlier deploy, deploying Vendor from this branch removes it. Decide whether to restore the route before deploying Vendor.
2. **Platform terms content.** The legal owner must supply version, https URL and (recommended) SHA-256. Until then terms stay `notConfigured`.
3. **Git index.** Several Phase 8.4 files appear as staged although no staging command was run in this work. Review `git status` before committing.
4. **Booking is at 490 of 500 CloudFormation resources.** Phase 8.4 fits, but the next Booking route or function will exceed the limit. Before further Booking work, adopt split stacks as Vendor did, or consolidate routes onto existing functions.
5. Explicit approval is required to commit, push, deploy, or create DEV test data.

---

## S. Deployment runbook (after approval)

1. Confirm the AWS account with `aws sts get-caller-identity --profile carish-new`.
2. Resolve blocker R1.
3. Deploy in order: Availability, Vendor, Booking, Partner BFF (`serverless deploy --stage dev`).
4. Smoke test with synthetic vendor and staff only: E1, E3, E4, E6.
5. Sync specs (`pnpm openapi:sync`) only after the deploy succeeds.

Rollback: redeploy the previous artifacts in reverse order. New items are additive and can stay in the tables; fenced visits are released by the recovery sweep or by compensation.

---

## T. Files changed

See `git status`. New source modules are listed in §B. Generated artifacts: `api-spec/OpenAPI/{identity,vendor,availability,booking}-service/openapi.json`, `api-spec/OpenAPI/partner-bff/openapi.json`, and the matching `api-spec/Postman/*/postman.json`.

---

## U. Definition of done

| Criterion | Status |
|---|---|
| Every in-scope gap reviewed, designed, implemented, tested and documented | Done |
| No regression against the baseline test and type-check results | Done (§I) |
| Specs match runtime (contract tests) | Done |
| Least-privilege IAM, no wildcards | Done |
| No secrets or sensitive data logged | Done |
| Mobile and Admin Web repositories untouched | Done |
| Committed, pushed, deployed | **Not done — awaiting approval** |
