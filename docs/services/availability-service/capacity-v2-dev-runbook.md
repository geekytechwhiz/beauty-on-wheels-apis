# Capacity V2 – DEV deployment and end-to-end runbook

Fresh-init DEV path for the V2 crew-minute capacity engine. DEV holds only disposable data, so no legacy obligation
migration is run; the activation scope uses the `freshInit` strategy and proves, server-side, that nothing legacy is
outstanding before it can leave `migrationPending`. Production activation still follows
[capacity-activation-runbook.md](./capacity-activation-runbook.md).

Collection: `postman/collections/capacity-v2-dev-e2e/` · Environment: `postman/environments/capacity-v2-dev.environment.yaml`.

## 1. Preconditions

- AWS profile `carish-new` with deploy rights in `ap-south-1`; DEV stage `dev`.
- A DEV operator principal (for the Postman SigV4 calls) allowed `lambda:InvokeFunction` on:
  `aps1dev-availability-api-dev-{createCapacityActivationScope,transitionCapacityActivationScope,recordCapacityFreshInitAssessment,verifyCapacityActivationScope,getCapacityActivationScope,resolveCapacityEngine,getCapacityGenerationStatus,getCapacityPoolInventory,getPlanCapacityReservation,listPlanCapacityReservations,getReservationAllocations,auditCapacityReservations,reserveBooking}`.
- Root admin bootstrapped (`+919090909090`), `FIXED_OTP_ENABLED` on identity DEV.
- CloudWatch alarm topic for DEV (the capacity alarms ship without `AlarmActions`; attach one before testing, see §8).

## 2. Configuration for DEV

| Service | Setting | Default | DEV value | Mode class |
|---|---|---|---|---|
| availability | `capacityReservationMode` (param) | `disabled` | `scoped` | authoritative, scope-gated |
| availability | `capacityInventoryMode` (param) | `shadow` | `shadow` | per-pool `inventoryMode` decides; leave default |
| availability | `capacityActivationAllowedStages` (param) | `''` | `dev` | enables the `stageAllowed` gate only |
| availability | `capacityMigrationApplyStages` (param) | `''` | `''` | legacy migration not used |
| service-catalog | `packageAvailabilityMode` (param) | `off` | `authoritative` | per community via registry |
| service-catalog | `customerPackageVendorFields` (param) | `include` | `include` | display only |
| booking | `CAPACITY_ENGINE` (env) | `legacy` | `scoped` | authoritative, scope-gated |
| booking | `PAYMENT_PROVIDER` (env) | `SANDBOX` | `SANDBOX` (or `RAZORPAY` with test keys) | – |
| booking | `PAYMENT_SANDBOX_ENABLED` (env) | `true` | `true` | – |
| booking | `RAZORPAY_KEY_ID/SECRET/WEBHOOK_SECRET` (env) | empty | test keys if `RAZORPAY` | – |

Never use Booking `CAPACITY_ENGINE=v2` or Availability `capacityReservationMode=nonProduction` for this test: both
are unguarded global switches that skip the activation registry.

## 3. Build and deploy

Validate first (no AWS writes):

```bash
pnpm install --frozen-lockfile
npx nx run-many -t test -p availability-service booking-service service-catalog-service partner-bff
export AWS_PROFILE=carish-new
(cd apps/availability-service && npx serverless package --stage dev --region ap-south-1 \
  --param="capacityReservationMode=scoped" --param="capacityActivationAllowedStages=dev")
(cd apps/booking-service && CAPACITY_ENGINE=scoped npx serverless package --stage dev --region ap-south-1)
(cd apps/service-catalog-service && npx serverless package --stage dev --region ap-south-1 --param="packageAvailabilityMode=authoritative")
(cd apps/vendor-service && npx serverless package --stage dev --region ap-south-1)
(cd apps/partner-bff && npx serverless package --stage dev --region ap-south-1)
```

Deploy in this order (each step only after the previous stack is `UPDATE_COMPLETE`):

```bash
export AWS_PROFILE=carish-new
# 1. Vendor – commitment supply + outbox events consumed by Availability
(cd apps/vendor-service && npx serverless deploy --stage dev --region ap-south-1)
# 2. Availability – registry, reservation engine, legacy guard; scoped mode sells nothing until a scope is authoritative
(cd apps/availability-service && npx serverless deploy --stage dev --region ap-south-1 \
  --param="capacityReservationMode=scoped" --param="capacityActivationAllowedStages=dev")
# 3. Catalog – projections and authoritative discovery (legacy communities unchanged)
(cd apps/service-catalog-service && npx serverless deploy --stage dev --region ap-south-1 --param="packageAvailabilityMode=authoritative")
# 4. Booking – scoped routing, getCapacityScopeObligations (needed by fresh-init proof)
(cd apps/booking-service && CAPACITY_ENGINE=scoped PAYMENT_PROVIDER=SANDBOX PAYMENT_SANDBOX_ENABLED=true \
  npx serverless deploy --stage dev --region ap-south-1)
# 5. Partner BFF – staff views
(cd apps/partner-bff && npx serverless deploy --stage dev --region ap-south-1)
```

User, identity, vehicle and authorizer stacks are unchanged; deploy them only if they are not already on DEV.
Booking is near the CloudFormation limits (≈469/500 resources, ≈920 KB template); if deploy reports
`Template may not exceed 1000000 bytes` or the resource limit, stop and split the stack before retrying.

After deploy, record API ids into the environment:

```bash
for s in user-service service-catalog-service vehicle-service partner-bff identity-v1-service; do
  (cd apps/$s && npx serverless info --stage dev --region ap-south-1 | rg -i 'endpoint|https://')
done
```

Smoke checks: `resolveCapacityEngine {communityId:"none"}` returns `{engine:"legacy"}`; a customer plan in any
community still prices and books through legacy.

## 4. Activation procedure (per scope, never global)

1. Community and vendor exist; commitment `ACTIVE`; pool inventory generated (`getCapacityGenerationStatus` ready).
2. `createCapacityActivationScope {scopeId, strategy:"freshInit", communityIds, vendorIds, capacityPoolIds, actor}` → state `shadow`.
   Vendor and community pointers are claimed; a vendor or community already in another scope is refused.
3. `transitionCapacityActivationScope → migrationPending` (closes legacy and V2 sales for the scope; legacy
   slot holds, `reserveBooking` and community visit holds now return 409 `LEGACY_CAPACITY_CLOSED`).
4. `recordCapacityFreshInitAssessment {scopeId, actor}`. Availability counts its own legacy holds/reservations and
   orphaned allocations and calls Booking `getCapacityScopeObligations` (paid plans, pending plan payments, active
   one-time bookings, open payment attempts, active legacy visits). Any count > 0, a truncated scan or a Booking
   failure records `verified:false`. Nothing is marked migrated.
5. `verifyCapacityActivationScope` – every gate passes (`freshInitVerified` re-checks live).
6. `→ readyForActivation`, then `→ authoritative` with `approvedBy` ≠ `actor`.
7. `resolveCapacityEngine` for the community returns `v2`; Catalog marks windows `bookable`.

Pause: `→ salesPaused` (all sales 409 `CAPACITY_SALES_CLOSED`, existing plans keep working). Resume: `→ authoritative`.
Rollback to `legacy` is refused once `firstV2SaleAt` is set.

## 5. Running the collection

```bash
postman collection run postman/collections/capacity-v2-dev-e2e \
  -e postman/environments/capacity-v2-dev.environment.yaml \
  --env-var awsAccessKeyId=$AWS_ACCESS_KEY_ID --env-var awsSecretAccessKey=$AWS_SECRET_ACCESS_KEY \
  --env-var awsSessionToken=$AWS_SESSION_TOKEN --export-environment tmp/dev-readiness/out/run-env.json
```

Vendor email verification is mandatory for checkout eligibility (otherwise `VENDOR_NOT_ELIGIBLE`). The token only
arrives by email; on DEV read it after submit-review (S07e) from table `dev-vendor`, PK `VENDOR#<vendorId>`, SK `PROFILE`,
attribute `emailVerificationOtp`, set `vendorEmailToken`, and run S07f before approval. Use the folder runner in two
passes (`--folder` up to S07e, then the rest) or run interactively.

Folders run in order; IDs are extracted into the environment. Polls (staff provisioning, inventory generation,
discovery, payment) retry with back-off via `setNextRequest`. `N4 Hold expiry` waits for the 15-minute hold and is
best run alone: `--folder "N4 Hold expiry (long-running- ~16-20 min)"`.

| Steps | What is proved |
|---|---|
| S00–S06 | admin/customer tokens; community (+ an outside community); category; platform package SEDAN 1199 (120 min per period = 4 visits × 30 min), morning window 06:00–10:00; published |
| S07–S10 | vendor onboarding, approval, two staff provisioned, crew, community coverage approved |
| S11–S14 | capabilities, crew-minute proposal (06:00–12:00 daily, 1 crew), accepted commitment, inventory generated, baseline consumed minutes |
| S15 | sales opened; engine `legacy` before scope; fresh-init scope → `migrationPending` → proof `verified` (all checks passed, 0 obligations) → gates → `readyForActivation` → `authoritative` (operator B); engine `v2` |
| S16–S19 | vehicle; discovery polled until `bookable`; package detail; `expectedTotalMinor` captured |
| S20–S24 | plan `PENDING_PAYMENT` with `capacityEngine:"v2"`; checkout holds full recurring capacity before payment; reservation `held`; sandbox SUCCESS; payment `COMPLETED`; reservation `confirmed`; cycle-1 allocations `confirmed`, later cycles `renewalReserved`; plan `AWAITING_FIRST_JOB`; visits materialised from the manifest |
| S25–S28 | assignment to the allocated crew leaves consumed minutes unchanged; staff 1 starts and completes; plan `ACTIVE`; completion does not re-debit; reservation and pool audits report no drift; gates still pass; Partner BFF view |

### Negative and resilience scenarios

| Folder | Expected |
|---|---|
| N1 Failed payment | sandbox FAILED → attempt `FAILED`, reservation `released`/`expired`, consumed returns to the pre-checkout value |
| N2 Duplicates | replayed checkout with the same `Idempotency-Key` returns the same attempt; second sandbox callback is a no-op; webhook replay deduplicated (skipped without a secret); consumed debited once |
| N3 Concurrency | two parallel checkouts on one plan → one `201`, one `409`; only one `held` reservation |
| N4 Hold expiry | after `CAPACITY_RESERVATION_HOLD_SECONDS` (900) the sweeper releases the hold; a late payment is routed to `manualReview` (`LATE_PAYMENT_RECOVERY_POLICY`) |
| N5 Reschedule/cancel | V2 visit reschedule, cancel and schedule → 409 `ALLOCATION_TRANSFER_NOT_SUPPORTED`; assigning a different crew → 409 |
| N6 Legacy isolation | legacy `reserveBooking` for the scope vendor → `LEGACY_CAPACITY_CLOSED`; outside-community engine for the scoped vendor → `closed` |
| N7 Pause/resume | `salesPaused` → new plan 409 `CAPACITY_SALES_CLOSED` (retryable), existing visits unaffected; resume → `authoritative` |
| N8 Supply reduction | change request to 06:00–08:00 approved with `BLOCK_SALES`; regenerated buckets; audit reports conflicts for allocations beyond new supply instead of silently dropping them; gates fail `supplyConflicts` until resolved |

For true cross-client concurrency (beyond N3), fire N parallel checkouts with distinct customers against one
nearly-full window:

```bash
for i in $(seq 1 10); do
  curl -s -X POST "$BOOKING/customer-plans/${PLAN[$i]}/payments" \
    -H "Authorization: Bearer ${TOKEN[$i]}" -H "Idempotency-Key: conc-$i-$RUN" \
    -o "out-$i.json" -w "$i %{http_code}\n" &
done; wait
```

Expected: successful holds × minutes per reservation ≤ free crew-minutes; the rest `409 SLOT_UNAVAILABLE`; the pool
audit reports no bucket with `consumedMinutes > capacityMinutes`.

## 6. Expected DynamoDB records

Availability table (`availability-table-dev`):

| Record | PK / SK | Key attributes after S24 |
|---|---|---|
| Pool | `CAPACITY_POOL#<poolId>` / `META` | `inventoryMode`, `generation`, contributor rows `CONTRIBUTOR#<commitmentId>` |
| Pool fence | `CAPACITY_POOL#<poolId>` / `ACTIVATION` | `scopeId`, `activationVersion` |
| Bucket | `CAPACITY_POOL#<poolId>#MONTH#yyyy-mm` / `DATE#<d>#CREW#<crewId>#BLOCK#<b>` | `capacityMinutes` (360/day/crew split into blocks), `consumedMinutes` += 30 per allocated visit, `version` |
| Manifest | `CAPACITY_MANIFEST#<id>` / `META`, `LINE#nnnnn` | one line per planned visit (4 per period) |
| Reservation | `CAPACITY_RESERVATION#<id>` / `META` | `status: confirmed`, `paymentAttemptId`, `planId`; `ALLOC#nnnnn#nn` rows: cycle 1 `confirmed`, later `renewalReserved` |
| Plan pointer | `CAPACITY_PLAN#<planId>` / `RESERVATION#<id>` | – |
| Payment pointer | `CAPACITY_PAYMENT_ATTEMPT#<id>` / `RESERVATION` | – |
| Owner index | GSI1 `CAPACITY_OWNER#<poolId>#<date>` | one item per allocation |
| Scope | `CAPACITY_ACTIVATION#<scopeId>` / `META`, `HISTORY#nnnnnnnn` | `state: authoritative`, `strategy: freshInit`, `freshInitAssessment.verified: true`, `firstV2SaleAt` set after S22 |
| Pointers | `CAPACITY_ACTIVATION_COMMUNITY#<id>`, `CAPACITY_ACTIVATION_VENDOR#<id>` | `scopeId` |
| Projection | `COMMUNITY#<id>` / `AVAILABILITY#<date>#<pkg>#<hash>` | refreshed after each inventory change |

Balance rule: `Δ consumedMinutes` across the pool = 30 × (allocation lines in the reservation) × crew size (1). Per-visit
crew-minutes come from `includedServices[].durationMinutes` (30); `vehiclePricing[].durationMinutes` (120) is the
period total (4 visits × 30) and is not used for allocation. S25c,
S27c and N2 assert Δ = 0 after assignment, completion and duplicate callbacks; N1/N4 assert the hold delta returns to 0.

Booking table: plan `capacityEngine: v2`, `capacityActivationScopeId`, `status` `PENDING_PAYMENT → AWAITING_FIRST_JOB → ACTIVE`,
`paymentStatus: PAID`; payment attempt `COMPLETED`; visits `capacityEngine: v2` with `allocatedCrewId` and
`serviceDate` from the manifest, `status` `SCHEDULED → IN_PROGRESS → COMPLETED`.

## 7. Recovery

| Symptom | Action |
|---|---|
| Fresh-init proof `verified:false` | Read `checks[]`/samples; cancel or complete the listed legacy items in DEV (do not delete records), then re-run `recordCapacityFreshInitAssessment`. If `complete:false`, the scan cap was hit – reduce scope. |
| Booking `getCapacityScopeObligations` timeout | Proof fails closed; re-run. Availability waits 55 s, Booking Lambda timeout 60 s. |
| Plan creation 409 `CAPACITY_SALES_CLOSED` | Scope not `authoritative`, vendor claimed by another scope, or paused – check `getCapacityActivationScope`. |
| Checkout 503/dependency error | Availability unreachable; V2 never falls back to legacy. Fix and retry with the same `Idempotency-Key`. |
| Payment success but reservation `expired` | Late payment → `manualReview`; reconcile via `auditCapacityReservations` and refund through the provider. |
| Audit drift | Pause (`→ salesPaused`), run pool audit, fix generation (`getCapacityGenerationStatus`), resume. |
| Stuck stream batch (Booking) | Booking stream has unbounded retries and no DLQ: inspect `IteratorAge`, fix the poison record's handler, redeploy. |
| Need to stop V2 before first sale | `→ legacy` (refused after `firstV2SaleAt`). After first sale use `salesPaused` only. |
| Full DEV rollback of config | Redeploy Booking with `CAPACITY_ENGINE=legacy` only after pausing every scope; existing V2 plans remain pinned to V2. |
