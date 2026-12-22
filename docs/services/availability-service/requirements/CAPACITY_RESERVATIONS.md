# Availability Service — Sold-capacity reservations (Phase 3)

Phase 3 adds a reservation engine on top of the commitment-driven inventory in [CAPACITY_INVENTORY.md](./CAPACITY_INVENTORY.md). It is **not connected to customer checkout** and runs only in shadow inventory. Legacy checkout, `holdSoldCapacity`, `legacyObligationValidator` and exact-time slots are unchanged.

## Execution mode

| `CAPACITY_RESERVATION_MODE` | Behaviour |
|---|---|
| `disabled` (default) | Prepare, hold and confirm return `RESERVATIONS_DISABLED`. Reads, workers and audits still run. |
| `nonProduction` | Allowed only when `CAPACITY_DEPLOYMENT_STAGE` is `dev`, `local`, `test`, `qa` or `sandbox`, and never on a stage matching `/prod/i`. Any other combination throws at startup. |

There is no live mode. Holds additionally require the pool to be `shadow`, published (`activeInventoryRevision = desiredInventoryRevision > 0`) and not fenced. These are enforced inside the hold transaction; no request field can relax them.

## Flow

1. **Prepare** (`prepareCapacityAllocation`). Reads the package from Catalog (`getPackageAllocationRequirements`, IAM invoke): published revision, per-visit durations, visits per period, visit window and preferred days, sales scope. Caller-supplied durations are never accepted. Plans the billing cycles and allocations and stores an immutable manifest with a SHA-256 checksum. Nothing is reserved.
2. **Hold** (`holdPlanCapacity`). Re-verifies the manifest checksum, then applies the allocations in chunked transactions. Each chunk carries the reservation lease guard, the pool guard, a checkpoint record, aggregated bucket increments conditioned on `availableMinutes` and the bucket's `inventoryRevision`, and one ownership record per allocation. Ends in `held` with `holdExpiresAt = now + 900 s`.
3. **Confirm** (`confirmPlanCapacity`). `paidBillingCycles` must be consecutive starting at 1. Paid cycles become `confirmed` and later cycles become `renewalReserved` (sold minutes, also counted in `renewalReservedMinutes`). Confirmation is allowed while `held`, including after `holdExpiresAt`, until the expiry worker has taken the hold.
4. **Release** (`releasePlanCapacity`). Caller reasons only (`holdExpired` is reserved for the worker). Returns minutes to the buckets.

Every write is conditional and idempotent: `CAPACITY_IDEMPOTENCY#{scope}#{sha256(key)}` stores the request checksum. A replay returns the stored result, and a different request with the same key returns `IDEMPOTENCY_CONFLICT`. A payment attempt owns at most one reservation.

## Planning rules

- **Cycles.** Monthly cycles use calendar months (`addCalendarMonths`) and weekly cycles are 7 days; there is no 180-day approximation. Auto-renew plans every complete cycle inside the horizon; non-auto-renew plans one cycle. Yearly, one-time and unknown periods return `UNSUPPORTED_PACKAGE_CONFIGURATION`.
- **Start date.** Must be between today and today + `CAPACITY_MAX_FUTURE_START_DAYS` in the pool timezone.
- **Spreading visits.** Visits are spread evenly over the eligible preferred days, at most one occurrence per service per date, longest service first. Fewer eligible days than visits returns `RECURRENCE_INFEASIBLE`.
- **Bucket choice.** Prefers a single bucket (a crew already used, then best fit), otherwise a contiguous chain on one crew and productive interval. Buckets must lie inside the visit window.
- **Failure codes.** `CAPACITY_HORIZON_INSUFFICIENT` when coverage ends before the cycle, `CAPACITY_UNAVAILABLE` when available < needed, otherwise `ALLOCATION_SEARCH_EXHAUSTED`.
- **Pool choice.** Community pools filtered by Catalog's fulfilment vendors and commitments; shadow, ready and unfenced; at most 10. Picks the fewest distinct crews, then `capacityPoolId`.
- **Vehicle type.** Passed to Catalog verbatim, so callers must use Catalog's vehicle code.

## Durability, expiry and recovery

- **Leases.** Each in-progress reservation (`holding`, `confirming`, `releasing`, `expiring`, `compensating`) holds a lease (60 s, extended per chunk). Ownership records are the source of truth: remaining work is recomputed from them, so a resumed workflow never applies a chunk twice.
- **`recoverCapacityReservations` (every minute).**
  - Holds that were interrupted are **compensated** (every applied chunk is released and the reservation becomes `failed`).
  - Interrupted confirm, release and expiry roll forward.
  - Stale supply fences are closed.
- **`expireCapacityHolds` (every minute).**
  - Holds with `paymentAssociation: none` expire at `holdExpiresAt`.
  - Checkout holds expire only when the payment-disposition provider returns `noPaymentInitiated` or `failed`. Phase 3 ships no provider, so the disposition is `unknown`: the hold is kept and re-checked every 5 minutes, and `CapacityExpiryDeferredPaymentUnknown` is recorded.
- **No TTL.** DynamoDB TTL is never used to release capacity, and no capacity record carries the table's `ttl` attribute.
- **Contention.** Transaction conflicts are retried with backoff. A failed bucket condition is classified as one of `CAPACITY_UNAVAILABLE`, `INVENTORY_REVISION_CHANGED`, `SALES_BLOCKED` or `SUPPLY_CONFLICT`.

## Supply changes

- **`acquireCapacitySupplyFence`.** Fences a pool against new holds (300 s). It is version-guarded on the pool and returns the committed ownership affected in the date range: reservation ids, allocations and minutes.
- **`releaseCapacitySupplyFence`.** Records the outcome as `applied` or `aborted`.
- **Expired fences.** Closed by recovery: `applied` if the commitment reached the expected version, otherwise `expired` with a `stuckSupplyFence` conflict.
- **`migrateReservationAllocation`.** Moves one single-bucket allocation from a retired or `supplyConflict` bucket onto replacement supply in one transaction, with an audit record. Generation is re-requested once the old bucket is empty, which clears `pendingAllocationMigration`. If no replacement fits, it opens an `insufficientReplacementCapacity` conflict.

## Audit

`auditCapacityReservations` checks that every bucket's held, sold and renewal-reserved minutes equal the sum of its active ownership records, and that every reservation's counters equal its own ownership. Drift opens a `reservationBalanceDrift` conflict; nothing is auto-corrected. The migration assessment script runs the same audit read-only (`recordConflicts: false`) and reports `activationBlockers`. Every pool reports `obligationCoverageNotReconciled` until legacy obligations are mapped.

## Access patterns (additions)

| Pattern | Operation | Key |
|---|---|---|
| Manifest header / lines | GetItem / Query | `CAPACITY_MANIFEST#{id}` / `META`, `LINE#{ordinal:5}` |
| Reservation, ownership, chunks, migrations | GetItem / Query | `CAPACITY_RESERVATION#{id}` / `META`, `ALLOC#{ordinal:5}#{part:2}`, `CHUNK#{op}#{opId}#{n:4}`, `MIGRATION#{id}` |
| Reservation by payment attempt | GetItem | `CAPACITY_PAYMENT_ATTEMPT#{id}` / `RESERVATION` |
| Reservations by plan | Query | `CAPACITY_PLAN#{planId}`, `begins_with(SK, RESERVATION#)` |
| Idempotency | GetItem | `CAPACITY_IDEMPOTENCY#{scope}#{hash}` / `META` |
| Supply fence | GetItem | `CAPACITY_POOL#{pool}` / `SUPPLY_FENCE#{id}` |
| Bucket owners for a date | Query GSI1 | `CAPACITY_OWNER#{pool}#{date}` (active ownership only) |
| Due expiry / workflow work / attention | Query GSI1 | `CAPACITY_RESERVATION_EXPIRY`, `CAPACITY_RESERVATION_WORK`, `CAPACITY_RESERVATION_ATTENTION`, `GSI1SK <= {now}~` |
| Expired fences | Query GSI1 | `CAPACITY_SUPPLY_FENCE_ACTIVE` |

No scans. The worker partitions are single GSI partitions holding only items that need work; shard them if volume grows.

## Error codes

All errors are returned as `{ error: { code, message, statusCode, retryable?, details? } }`. The following are retryable: `INVENTORY_GENERATION_IN_PROGRESS`, `INVENTORY_REVISION_CHANGED`, `SUPPLY_CHANGE_IN_PROGRESS`, `RESERVATION_IN_PROGRESS`, `DEPENDENCY_UNAVAILABLE`. The full list is in `domain/reservation-errors.ts`.

## Not in Phase 3

- **Payments.** No payment provider integration: no Razorpay changes, no refunds, and no payment events are published.
- **Booking and checkout.** No booking or checkout calls.
- **Inventory.** No authoritative inventory, and legacy obligations are not reconciled.
- **IAM.** All functions share the service role; Serverless v3 has no per-function roles without a plugin.
