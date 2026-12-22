# Capacity V2 activation runbook (Phase 6)

Operator procedure for moving one community scope from legacy capacity to the
V2 crew-minute ledger. Every tool below is an IAM-invoked Lambda in
`aps1dev-availability-api-<stage>`; none has an HTTP route.

Nothing in this document has been executed against AWS. Deployment, migration
apply, activation in a shared environment and production cutover each need
explicit repository-owner approval before they are run.

## 1. Model

- **Activation scope**: up to 15 communities, their vendors and up to 80
  capacity pools, all in one timezone. A community or pool belongs to at most
  one scope (conditional pointer rows enforce this).
- **States**: `legacy` → `shadow` → `migrationPending` →
  (`reconciliationRequired` ↔ `migrationPending`) → `readyForActivation` →
  `authoritative` ↔ `salesPaused`.
- **Sales engine per state**: `legacy`/`shadow` sell through legacy;
  `authoritative` sells through V2; every other state is **closed** (new
  sales refused with retryable `409 CAPACITY_SALES_CLOSED`, never a silent
  legacy fallback and never shown to customers as sold out).
- **Fences**: each pool carries an activation fence row
  (`CAPACITY_POOL#<id>` / `ACTIVATION`) with `salesOpen` and
  `activationVersion`. Every V2 hold transaction condition-checks it, so a
  pause takes effect for in-flight holds too.
- **Pinning**: Booking stores `capacityEngine`, `capacityActivationScopeId`
  and `capacityActivationVersion` on new plans; existing plans keep the engine
  they were sold with.
- **Vendor claim**: a vendor belongs to at most one scope. Once that scope
  stops selling legacy, Booking (`scoped`) refuses new legacy plans and legacy
  plan payments for the vendor in every community, including ones outside the
  scope, because legacy Vendor plan capacity and V2 crew minutes would spend
  the same crews.
- **Flags do not activate anything**:
  - `CAPACITY_RESERVATION_MODE=scoped` (Availability) and `CAPACITY_ENGINE=scoped`
    (Booking) only route by the registry.
  - `CAPACITY_ACTIVATION_ALLOWED_STAGES` / `CAPACITY_MIGRATION_APPLY_STAGES`
    default to empty, so no stage can activate or apply until it is listed.
  - `PACKAGE_AVAILABILITY_MODE=authoritative` (Catalog) shows `bookable:true`
    only where Availability reports the community's engine as `v2`.

## 2. Activation gates

`verifyCapacityActivationScope` evaluates these read-only; the transition to
`readyForActivation` and `authoritative` re-evaluates them server-side.

| Gate | Passes when |
|---|---|
| `stageAllowed` | Stage is in `CAPACITY_ACTIVATION_ALLOWED_STAGES` |
| `sharedCrewClosure` | No crew in the scope also serves a pool outside it |
| `migrationVerified` | Legacy-migration scopes only: attached run is `verified` |
| `freshInitVerified` | Fresh-init scopes only: a server-computed assessment was recorded as `verified` **and** a live re-check passes every fresh-init check (below) |
| `noBlockingFindings` | Run has no blocking findings: missing or untrusted duration, unknown or pending payment, active hold, out of scope, timezone mismatch, no supply, capacity deficit |
| `noUnknownPayments` | No obligation with payment status `unknown` |
| `noOpenConflicts` | No open supply or legacy-obligation conflict on any scope pool |
| `balancesReconciled` | Ownership audit finds no drift through the horizon |
| `inventoryCurrent` | Every pool has a published, current inventory revision |
| `horizonCovered` | Coverage reaches today + horizon months − 1 |
| `timezoneConsistent` | All pools share the scope timezone |
| `approvalRecorded` | `authoritative` only: `approvedBy` present and different from `actor` |

### Fresh-init checks

A fresh-init scope is one whose communities and vendors carry no legacy
customer obligation. The operator never supplies counts; Availability
computes them (`recordCapacityFreshInitAssessment` rejects a caller-supplied
`legacyObligationCount` or `sourceSnapshotId`). Each check must report 0:

| Check | Source |
|---|---|
| `paidObligations` | Booking `getCapacityScopeObligations`: paid legacy plans, active one-time bookings, active legacy package visits |
| `outstandingPaymentAttempts` | Booking: `PENDING` payment attempts on legacy plans and one-time bookings |
| `activeLegacyReservations` | Availability legacy rows: active slot holds (hour buckets now−48 h..now+24 h), `booked` community-visit reservations, confirmed slot allocations from today through the horizon, for scope vendors |
| `orphanedAllocations` | V2 bucket minutes consumed or owned on scope pools before the first V2 sale |
| `conflictingResourceOwnership` | Scope crews serving pools outside the scope, or scope pools fenced by another scope |
| `sourceComplete` | Booking enumerated everything within its read budget (`complete: true`) |

Booking counts only records not pinned to `capacityEngine: v2`, so the live
re-check stays valid on resume after V2 sales begin. Booking unavailable or
not configured fails the assessment closed; nothing is recorded.

The assessment requires sales to be closed (`migrationPending` or
`reconciliationRequired`) so no legacy sale can land between the proof and
activation. Once a scope is closed or authoritative, the legacy slot hold,
`reserveBooking` and community-visit hold/reserve paths refuse new work on the
scope's vendors and communities with `409 LEGACY_CAPACITY_CLOSED` (Booking
surfaces it as `409 SLOT_UNAVAILABLE`).

## 3. Deploy plan (inert by default)

Deploy order matters because each consumer must tolerate the producer's old
shape. All new settings default to "off".

1. **Availability**: new activation/migration functions, `resolveCapacityEngine`,
   alarms, `salesEngine` on `getPackageAvailability`. Defaults:
   reservation mode unchanged, both stage allowlists empty.
   Verify: functions exist, no API Gateway methods for them, alarms present,
   `getPackageAvailability` returns `salesEngine: "legacy"` for an unregistered
   community.
2. **Booking**: `CAPACITY_ENGINE` stays `legacy`; IAM may invoke
   `resolveCapacityEngine`; new read-only `getCapacityScopeObligations`
   (Availability invokes it for fresh-init proofs; until it exists the
   assessment fails closed). Verify: plan creation unchanged.
3. **Service Catalog**: `PACKAGE_AVAILABILITY_MODE` unchanged,
   `CUSTOMER_PACKAGE_VENDOR_FIELDS=include`. Verify: customer package
   responses byte-compatible apart from documentation.
4. **Partner BFF**: `GET /partner/{vendorId}/availability`. Verify: owner gets
   200; staff without `communities:manage` gets 403; another vendor's id gets
   403.

Packaging was validated locally from an isolated copy with AWS lookups stubbed
(account id, region, one SSM parameter); a real `serverless package` needs
read-only AWS credentials for those lookups.

## 4. Cutover (per scope)

| # | Step | Tool / evidence | Stop if |
|---|---|---|---|
| 1 | Confirm deploy plan steps 1–4 are live, Availability `CAPACITY_RESERVATION_MODE=scoped`, Booking `CAPACITY_ENGINE=scoped` (inert until a scope exists: unregistered communities route legacy), and alarms are routed to on-call | Stack outputs, Lambda env, alarm actions | Any alarm has no action; either service not `scoped` |
| 2 | Choose scope: communities, vendors, pools; check shared-crew closure | `verifyCapacityActivationScope` after step 3 | Closure fails: widen the scope |
| 3 | Create scope (state `legacy`) | `createCapacityActivationScope` `{scopeId, communityIds, vendorIds, capacityPoolIds, strategy, actor}` | Pointer conflict |
| 4 | Classify: `freshInit` (no legacy obligations) or `legacyMigration` | Section 6 of the Phase 6 report | Unknown |
| 5 | Run the read-only supply assessment | `scripts/assess-capacity-migration.ts --supply … --table …` | Supply conflicts, horizon gaps |
| 6 | Export legacy obligations for the scope from Booking (paid visits, renewals, one-time appointments, unscheduled entitlements, active holds) with payment status and duration snapshot | Booking export (not yet built) | Export missing fields |
| 7 | Assess the obligations (read-only) | `assessLegacyCapacityMigration` `{scopeId, sourceSnapshotId, obligations}` | Blocking findings or unknown payments: fix at source first |
| 8 | Fresh-init only: close sales (`transitionCapacityActivationScope` → `migrationPending`), then compute and record the proof, then skip to 13. Steps 6, 7 and 9–12 do not apply | `recordCapacityFreshInitAssessment` `{scopeId, actor}` | `verified: false` (inspect `assessment.checks[].sampleIds`), `DEPENDENCY_UNAVAILABLE` |
| 9 | Close sales for the scope | `transitionCapacityActivationScope` → `migrationPending` | — |
| 10 | Dry-run the migration | `startLegacyCapacityMigration` (dry-run is default) | Report differs from step 7 |
| 11 | Apply (second operator) | `startLegacyCapacityMigration` `{dryRun:false, confirmScopeId, approvedBy}` then `runLegacyCapacityMigration` until status is `verified` or `reconciliationRequired` | Exceptions, lease-lost alarms |
| 12 | Attach the run and reconcile until verified | `attachCapacityMigration`; on drift → `reconciliationRequired`, fix, re-run. After fixing exceptions at source (payment, duration, supply), start a new run from a corrected snapshot: obligations an earlier run placed are adopted, not debited again, and a changed duration becomes an exception | Drift persists |
| 13 | Verify all gates | `verifyCapacityActivationScope` | Any gate fails |
| 14 | Move to `readyForActivation` | `transitionCapacityActivationScope` | Gates fail |
| 15 | Activate (second operator approves) | `transitionCapacityActivationScope` → `authoritative` `{approvedBy}` | Approval missing |
| 16 | If wanted, switch Catalog to `PACKAGE_AVAILABILITY_MODE=authoritative`. Booking must already be `CAPACITY_ENGINE=scoped` (step 1): with `legacy` it would keep selling legacy plans into an authoritative community | Deploy parameters | Booking not `scoped` |
| 17 | Watch for 24 h: hold success, checkout mismatch, routing rejections, drift; then sign off | Alarms in section 6 | Any page: pause (section 5) |

Steps 9–12 keep the scope closed, so customers see `unknown` and checkout
returns a retryable 409 for that window. Schedule them off-peak.

## 5. Pause and rollback

- **Pause** (any time after activation): transition to `salesPaused`. New V2
  holds fail at the fence, in-flight holds roll back atomically, existing
  reservations stay. Resume by transitioning back to `authoritative` (gates
  re-run).
- **Rollback before the first V2 sale** (`firstV2SaleAt` unset): transition to
  `legacy`. Migrated allocations stay as audit records owned by the migration
  run; legacy remains the sales ledger.
- **Rollback after the first V2 sale**: transition to `legacy` is refused.
  V2-sold plans have no legacy capacity record, so switching back would
  oversell. Options: stay paused and fix forward, or move to
  `reconciliationRequired` and re-migrate. A reverse migration (V2 → legacy)
  is not built.
- Never reset bucket balances to zero; drift is fixed by reconciliation from
  allocations.

## 6. Alarms and responses

| Alarm | Meaning | First response |
|---|---|---|
| `capacity-activation-sales-paused` | An authoritative scope was paused | Confirm it was intentional; if not, find the actor in scope history |
| `capacity-engine-routing-rejected` (>50 / 15 min) | Many checkouts refused by a closed scope | Check scope state; a scope stuck in `migrationPending` needs the run finished or rolled back |
| `capacity-legacy-migration-exception` | An obligation could not be placed | Inspect run obligations with status `exception`; add supply or fix the source record; re-run |
| `capacity-legacy-migration-reconciliation-required` | Run finished with drift or missing ownership | Run reconcile; do not activate |
| `capacity-legacy-migration-lease-lost` (>2 / 15 min) | Competing runners or timeouts | Only one operator invokes the runner; reserved concurrency is 2 |
| `package-availability-checkout-mismatch` | Checkout refused an advertised profile | Expected occasionally (races); sustained: compare projection vs buckets with `reconcilePackageAvailability` |
| `package-availability-drift` | Missed stream invalidation | Scheduled sweep corrects it; check stream lag and DLQ |
| `package-availability-work-abandoned` | A projection exhausted retries | Inspect worker errors; projection reads report `unknown` meanwhile |

The existing capacity alarms have no `AlarmActions`; routing them to the on-call
SNS topic is a cutover prerequisite (step 1).

## 7. Rehearsals before production

1. Pause mid-hold: start a hold, pause the scope, confirm the hold rolls back.
2. Missed invalidation: drop one stream batch, confirm the sweep corrects drift.
3. Runner takeover: kill a runner mid-run, confirm the next one resumes from
   the checkpoint and the stale one is fenced out.
4. Rollback before first sale on a staging scope.
