# Availability Service — Commitment-driven capacity inventory (Phase 2)

Availability Service turns Vendor Service crew-minute commitments into **date-specific, crew-level, non-overlapping capacity buckets**. Phase 2 runs in **shadow mode**: inventory is generated, validated and queryable, but it is never the sales authority. Legacy checkout (`legacyObligationValidator`, slot holds, community visits) is unchanged.

Code: `apps/availability-service/src/capacity-inventory/`. Vendor Service remains the source of truth for committed supply (see `docs/services/vendor-service/requirements/CREW_MINUTE_CAPACITY.md`).

## Inputs

- **Events:** `VendorCommitmentActivated`, `VendorCommitmentUpdated`, `VendorCommitmentCancelled` (`eventVersion 1.0.0`, source `vendor-service`) on the vendor event bus → EventBridge rule → SQS (`…-availability-capacity-commitment`, DLQ after 8 receives) → `onVendorCapacityCommitment`.
- **Pull:** `getCapacityCommitmentSupply` (Vendor internal Lambda, IAM invoke) through `LambdaVendorSupplyClient` — used by reconciliation only. No access to the vendor table.
- **Shared schedule semantics:** `libs/event-platform/src/core/contracts/vendor-capacity-commitment.schedule.ts`. Vendor validation and Availability generation resolve schedules (exceptions > crew override > default, breaks, DST) through the same functions.

## Calculation

Per pool, per civil date in the pool timezone, per crew:

1. Resolve the crew-day schedule; productive segments = working − breaks.
2. Contributions are processed in a stable order (`effectiveFrom`, then `commitmentId`). A crew-minute already claimed by an earlier contribution is not counted again; the overlap is recorded as a `duplicateCrewContribution` conflict.
3. Segments are split at the pool's fixed block boundaries (`CAPACITY_BLOCK_SEGMENT_BOUNDARIES`, frozen on the pool at creation so block ids stay stable).
4. Productive minutes are **elapsed** minutes (DST-aware). Buffer per crew-day-commitment: `sellable = floor(productive × (100 − buffer%) / 100)` — rounding never shrinks the buffer. Sellable minutes are spread over the blocks by largest remainder, so block sums equal the daily sellable total exactly.
5. `salesBlocked` commitments still produce buckets with status `salesBlocked` and zero available minutes.

## Horizon

`[today, addCalendarMonths(today + maxFutureStartDays, horizonMonths) − 1 day]` in the pool timezone (defaults 6 months, 7 days). `extendCapacityHorizon` (hourly) requests a `horizonExtension` revision for ready pools whose `nextHorizonCheckAt` (UTC instant of the next local midnight) has passed. Past buckets are never rewritten.

## Bucket balances

| Field | Meaning |
|---|---|
| `supplyMinutes` | Sellable minutes from the current revision (0 once retired) |
| `heldMinutes`, `soldMinutes` | Demand. **Never reset by generation**; always carried forward |
| `renewalReservedMinutes` | Phase 3: the part of `soldMinutes` reserved for unpaid future billing cycles |
| `inventoryRevision` | Phase 3: revision that last changed this bucket's supply; unchanged buckets keep theirs, so holds are only invalidated by real changes |
| `availableMinutes` | `max(0, supply − held − sold)` only while `status = active`, otherwise 0 |
| `deficitMinutes` | `max(0, held + sold − supply)` |

Status precedence: retired → `cancelled` / `superseded` / `closed`; deficit → `overcommitted`; any block reason → `salesBlocked`; else `active`. Reductions below demand produce `overcommitted` buckets plus an `overcommitted` conflict; demand is never dropped. A new block that overlaps a retired block carrying demand is marked `pendingAllocationMigration` (Phase 3 moves allocations).

## Generation jobs

One job per `(pool, revision)`. Statuses: `pending`, `generating`, `validating`, `ready`, `failedRetryable`, `failedPermanent`, `superseded`, `reconciliationRequired`.

- **Revision fencing:** every bucket write is a transaction that includes `ConditionCheck pool.desiredInventoryRevision = :revision` and `ConditionCheck job.leaseToken = :token`. A newer revision or a lost lease aborts the write.
- **Lease:** `leaseToken` + `leaseExpiresAt` (default 120 s); attempts are counted; `maxAttempts` → `failedPermanent`.
- **Chunks:** one checkpoint per month (`CHUNK#YYYY-MM`). A resumed run skips finished months. A run yields when its time budget runs out; `runCapacityGenerationWorker` (every 2 min) resumes due jobs.
- **Validation:** read-back of every generated date against the plan (missing / mismatched / unplanned / overlapping buckets, buffer rule). Any issue → `failedPermanent` with a `generationFailed` conflict; nothing is published.
- **Publication barrier:** one transaction sets `pool.activeInventoryRevision = revision`, `generationStatus = ready`, coverage, the job to `ready`, and contributor/commitment `appliedVersion`. Consumers treat a pool as consistent only when `active == desired`. Buckets are updated in place, so this is a **readiness barrier, not snapshot isolation** — acceptable only because shadow inventory is never sold (see limitations).
- Retryable failures back off `30 s × 2^attempt` (max 15 min). DynamoDB TTL is not used for any capacity record.

## Event intake

| Case | Outcome |
|---|---|
| New version | Snapshot stored (`SUPPLY#v`, immutable, SHA-256 checksum of canonical JSON); commitment state, contributor and a new pool revision written in one transaction |
| Same version, same checksum | `duplicate` (acknowledged) |
| Same version, different checksum | `integrityConflict`: `supplyIntegrity` conflict, metric, nothing applied |
| Older than desired, or after cancellation | `stale` (acknowledged; cancellation cannot be reopened) |
| Pool identity differs (vendor/community/timezone/pool id) | `poolMismatch` conflict |
| More than 40 live contributors | `contributorLimit` conflict |
| Schema / semantic violation, wrong source, event type contradicting status | Non-retryable → DLQ |
| Transient failure | SQS partial batch failure → redelivery |

Version gaps are logged; the gap is closed by the reconciliation sweep (pull from Vendor).

## Modes

`CAPACITY_INVENTORY_MODE`: `legacy` (record supply, no generation), `shadow` (default; generate, never sell). `authoritative` **throws at startup** in Phase 2. Sale-purpose reads (`purpose: 'sale'`) are rejected with `SHADOW_INVENTORY_NOT_SELLABLE` and counted (`CapacityShadowInventorySalesAttempt`).

## Internal APIs (IAM invoke only, no HTTP route)

API Gateway–shaped events are rejected with `403 FORBIDDEN`. Errors use `{ error: { code, message, statusCode } }`.

| Function | Input | Notes |
|---|---|---|
| `getCommunityCapacityPools` | `communityId` | Pool summaries; `sellable` is always false in shadow |
| `getCapacityPoolInventory` | `capacityPoolId`, `fromDate`, `toDate`, `crewId?`, `includeRetired?` | ≤ `CAPACITY_MAX_QUERY_DAYS` (93) |
| `getCommunityCapacityInventory` | `communityId`, dates, `offeringId?` | ≤ 31 days, ≤ 50 pools; per-date state `supplied` / `zeroSupply` / `notGenerated` |
| `getVendorCapacityUtilization` | `vendorId`, dates | Supply, held, sold, deficit |
| `getCapacityGenerationStatus` | `capacityPoolId` | Revisions, recent jobs (lease token stripped), completed months |
| `assessCapacitySupplyChange` | `proposedSupply` | Advisory only. `indeterminate` while legacy obligations are not reconciled. **Does not replace `legacyObligationValidator`.** |
| `reconcileCapacityInventory` | `capacityPoolId` | Pull from Vendor, ingest missed versions, re-request generation |
| `getCapacityInventoryConflicts` | `capacityPoolId?`, `cursor?` | Open conflicts |

## DynamoDB access patterns (availability table, existing GSI1)

| # | Pattern | Operation | Key |
|---|---|---|---|
| A1 | Pool | GetItem | `CAPACITY_POOL#{pool}` / `META` |
| A2 | Contributors | Query | `CAPACITY_POOL#{pool}`, `begins_with(SK, CONTRIBUTOR#)` |
| A3 | Jobs (latest first) | Query | `CAPACITY_POOL#{pool}`, `begins_with(SK, GENERATION#)`, descending |
| A4 | Pool conflicts | Query | `CAPACITY_POOL#{pool}`, `begins_with(SK, CONFLICT#)` |
| A5 | Buckets for a date range | Query per month | `CAPACITY_POOL#{pool}#MONTH#{YYYY-MM}`, `SK BETWEEN DATE#{from} AND DATE#{to}~` |
| A6 | Adjustment history | Query | same month PK, `begins_with(SK, ADJUSTMENT#{date})` |
| A7 | Generation checkpoints | Query | `CAPACITY_GENERATION#{pool}#{rev:8}` / `CHUNK#{month}` |
| A8 | Commitment state / snapshot | GetItem | `CAPACITY_COMMITMENT#{id}` / `STATE`, `SUPPLY#{v:6}` |
| A9 | Pools by community / vendor | Query + BatchGet | `COMMUNITY#{id}` or `VENDOR#{id}`, `begins_with(SK, CAPACITY_POOL#)` |
| A10 | Due generation work | Query GSI1 | `CAPACITY_GENERATION_WORK`, `GSI1SK <= {now}~` |
| A11 | Jobs needing attention | Query GSI1 | `CAPACITY_GENERATION_ATTENTION` |
| A12 | Pools due for horizon roll | Query GSI1 | `CAPACITY_POOL_HORIZON`, `GSI1SK <= {now}~` |
| A13 | Open conflicts | Query GSI1 | `CAPACITY_CONFLICT_OPEN` |
| A14 | Overcommitted buckets | Query GSI1 | `CAPACITY_OVERCOMMITTED` |
| A15 | Commitments awaiting apply | Query GSI1 | `CAPACITY_COMMITMENT_PENDING` |

GSI1 namespaces are sparse (keys removed when the condition clears). No scans in runtime paths. The worker namespaces are single GSI partitions; they carry only items needing work, which is low volume, but should be sharded if job volume grows beyond a few hundred writes per second.

## Metrics (EMF, no per-entity dimensions)

`CapacityCommitmentEventReceived/Duplicate/Stale/Invalid`, `CapacitySupplyIntegrityConflict`, `CapacityGenerationStarted/Completed/Failed/Duration/Stuck/Superseded`, `CapacityInventoryVersionLag`, `CapacityInventoryHorizonGap`, `CapacityInventoryDrift`, `CapacityInventoryConflict`, `OvercommittedCapacityBuckets`, `CapacityInventoryDeficitMinutes`, `CapacityShadowInventorySalesAttempt`, `CapacityVendorSupplyFailure`. Alarms: commitment DLQ depth > 0; generation worker errors.

## Migration assessment (read-only)

`src/capacity-inventory/scripts/assess-capacity-migration.ts --supply <file> [--table <availability table>] [--today YYYY-MM-DD]`. Reads a Vendor supply export, computes the expected sellable minutes per pool over the horizon, flags invalid supply / identity mismatches / contributor limits / duplicate crew contributions, and (with `--table`) compares with generated pools using GetItem and Query only. No `--apply` mode. Every pool reports `obligationCoverage: notReconciled`.

## Assumptions (decisions not yet confirmed by product)

1. Buffer is applied per crew-day per commitment, rounded down; block-level remainders go to the earliest block on ties.
2. Earlier `effectiveFrom` wins when two commitments claim the same crew-minute; the later contribution is reduced, not rejected. **Phase 3:** every block of that crew on that date is additionally `salesBlocked` with reason `supplyConflict`, and each overlapping interval is reported, until the duplicate supply is resolved.
3. Max future start offset defaults to 7 days; block boundaries default to none (one block per productive interval).
4. A cancelled commitment's future buckets are retired (`cancelled`); history and demand are kept.
5. Past dates are never regenerated; generation starts at today in the pool timezone.

## Phase 3

Sold-capacity reservations (planning, hold, confirm, release, expiry, supply fences, allocation migration, audit) are documented in [CAPACITY_RESERVATIONS.md](./CAPACITY_RESERVATIONS.md). Phase 3 also hardened generation: bucket writes are version-conditioned and retried on conflict, and duplicate crew supply sales-blocks the affected crew-dates.

## Known limitations (Phase 3 inputs)

- Buckets are updated in place; a revision is not snapshot-isolated. Authoritative selling needs versioned reads or a read fence on `activeInventoryRevision`.
- Legacy holds, community-visit reservations and bookings are not mapped to buckets (`obligationCoverage = notReconciled`); `assessCapacitySupplyChange` is therefore advisory and returns `indeterminate` for reductions.
- All functions share the service IAM role; least-privilege per function is not yet in place.
- The pre-existing authorization gaps listed in the Phase 2 report remain release blockers for authoritative mode.
