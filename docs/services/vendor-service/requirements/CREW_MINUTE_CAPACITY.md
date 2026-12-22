# Vendor Service — Crew-minute committed capacity (Phase 1)

Vendor Service is the source of truth for **committed operational capacity**. A crew-minute commitment (`schemaVersion: 2`) records which crews a vendor commits to a community, on which days and hours, for which Catalog offerings, and for how long. It does not store held, sold or available minutes — Availability Service owns inventory (Phase 2).

Legacy slot-unit commitments (`schemaVersion: 1`, no attribute stored) are unchanged and keep working with `holdSoldCapacity`, `confirmSoldCapacity`, `releaseSoldCapacity`, `claimedPeriodQuantity`, `reservedSoldQuantity` and `CommitmentDaySold`.

## Capacity model

Code: `apps/vendor-service/src/domain/crew-capacity.ts` (pure, integer minutes).

- **Unit:** one crew working one minute (`crewMinutes`). A crew counts once regardless of how many people it has. Two crews give double the minutes.
- **Terms** (`CrewCapacityTerms`): `timezone` (IANA), `workingDays`, `workingIntervals`, `breakIntervals`, `supportedOfferingIds`, `operationalBufferPercent`, `crewIds` (or `crewCount` until the vendor chooses crews at accept), optional per-crew `crewSchedules`, and dated `exceptions` (closures or changed hours, optionally per crew).
- **Productive minutes** per crew-day = working minutes − break minutes, after applying crew schedules and exceptions. Example: one crew, 09:00–18:00 with a 13:00–14:00 break → 480 minutes/day.
- **Throughput is not stored.** `illustrativeServiceThroughput(minutes, durationMinutes)` exists for display and tests only; service duration comes from Catalog and is a Phase 2 input. 480 minutes / 10-minute wash = 48 per day, 240 per five-day week.
- **Validation** (`validateCrewCapacityTerms`): HH:mm times, non-empty intervals, no overnight intervals, no overlapping working intervals or breaks, breaks inside working hours, productive capacity > 0, valid IANA timezone, effective range ordering, at most 10 crews / 6 intervals / 6 breaks / 60 exceptions / 20 offerings, no duplicates, buffer 0–50 %.
- **Pool id:** `capacityPoolIdFor({vendorId, communityId, crewIds})` = `pool_` + 24 hex chars of a SHA-256 over sorted inputs. The same crew set in the same community always yields the same pool.

### Committed row (`CapacityCommitment`, schemaVersion 2)

Additive attributes on the existing item: `schemaVersion`, `commitmentVersion` (starts at 1, +1 per approved change; separate from any concurrency counter), `capacityPoolId`, `capacityTerms`, `capacitySummary`. Legacy fields (`quantity`, `scope.offeringId` = primary offering, `window` derived from the terms envelope, `rate`) are still written so existing sales and Catalog flows are unaffected. `commitmentId` and `capacityPoolId` never change across versions.

## DynamoDB access patterns (new)

All in the existing `${stage}-vendor` table. No new GSI; GSI1 is reused with a sparse namespace.

| # | Pattern | Operation | Key |
|---|---|---|---|
| C1 | Commitment revision by version | GetItem | `PK=VENDOR#{vendorId}`, `SK=CAPACITY_COMMITMENT_REVISION#{commitmentId}#{version:6}` |
| C2 | All revisions of a commitment | Query | `PK=VENDOR#{vendorId}`, `begins_with(SK, CAPACITY_COMMITMENT_REVISION#{commitmentId}#)` |
| C3 | Outbox row | GetItem (consistent) | `PK=VENDOR#{vendorId}`, `SK=CAPACITY_EVENT#{commitmentId}#{version:6}` |
| C4 | Pending outbox rows older than T | Query GSI1 | `GSI1PK=CAPACITY_EVENT_PENDING`, `GSI1SK < {T}` (sparse; keys removed on publish) |
| C5 | Commitments in a pool | Query | `PK=CAPACITY_POOL#{poolId}`, `begins_with(SK, COMMITMENT#)` |
| C6 | Crew occupancy for overlap check | Query (consistent) | Existing `PK=VENDOR#{vendorId}`, `begins_with(SK, CAPACITY_COMMITMENT#)` after a consistent read of `SK=CAPACITY_LEDGER` |
| C7 | All commitments (migration report) | Query GSI1 | Existing `GSI1PK=CAPACITY_COMMITMENT` |

| PK | SK | entityType |
|---|---|---|
| `VENDOR#{vendorId}` | `CAPACITY_COMMITMENT_REVISION#{id}#{v}` | `CapacityCommitmentRevision` (immutable, create-only) |
| `VENDOR#{vendorId}` | `CAPACITY_EVENT#{id}#{v}` | `CapacityCommitmentOutboxEvent` |
| `CAPACITY_POOL#{poolId}` | `COMMITMENT#{id}` | `CapacityPoolMember` |

## Concurrency and crew overlap

Accept and change approval run one `TransactWriteItems`:

1. Proposal / change request conditional update (state machine).
2. Commitment put or conditional update (`commitmentVersion = :expected` for changes).
3. `CAPACITY_LEDGER` update conditioned on the version read **consistently before** listing the vendor's commitments. Any concurrent accept/approve for the same vendor bumps the ledger, so the second transaction fails — at most one wins (T10).
4. Revision and outbox `Put` with `attribute_not_exists(PK)`.
5. Pool member `Put` (accept only).
6. One `ConditionCheck` per crew: `status = ACTIVE` (skipped on cancel).

Overlap is computed in memory from the consistent list (no GSI read): the same crew may not be committed twice on the same date with intersecting productive intervals (`CREW_ASSIGNMENT_OVERLAP`, 409). Different crews, or the same crew on non-overlapping dates/hours, are accepted.

Crew eligibility at accept/counter: crew exists, `ACTIVE`, and has at least two active staff members. Supported offerings must be enabled packages in the vendor's capabilities (fails closed).

## Proposal lifecycle

- **Create** (admin): optional `capacityTerms`. When present, `serviceWindow.dailyWindow`/`daysOfWeek` are derived from the terms envelope; conflicting client values → `SERVICE_WINDOW_TERMS_MISMATCH`. The primary `packageScope.offeringId` is always first in `supportedOfferingIds`.
- **Counter** (vendor): may propose `crewIds`; validated immediately and re-validated on accept.
- **Accept** (vendor): `crewIds` chosen in order: request body → counter → proposal terms. Only the vendor may choose crews (`CREW_ASSIGNMENT_BY_VENDOR_ONLY`). Idempotent: re-accepting an accepted crew-minute proposal returns the same commitment (T11); a different crew set → `ALREADY_ACCEPTED`.

## Change requests

`POST` change request accepts `requestedQuantity`, `requestedTerms` (partial terms), `requestedEffectiveTo`, or `cancel: true` alone. Terms changes apply to crew-minute commitments only (`TERMS_CHANGE_NOT_SUPPORTED`). The service classifies changes (`changeKinds`: crewsAdded, crewsRemoved, hoursIncreased, hoursReduced, workingDaysChanged, validityExtended, validityShortened, offeringsAdded, offeringsRemoved, exceptionsChanged, bufferChanged, quantityChanged, cancelled) and whether the change `reducesSupply` (any crew-day loses minutes, an offering is removed, or quantity drops).

Approval (admin):

- Additive changes: crews and new offerings re-checked, overlap re-checked, legacy aggregate growth check kept.
- Reductions and cancellation with obligations (`reservedSoldQuantity` or `claimedPeriodQuantity` > 0) require `replacementCoverageDecision` (`COVERED_ELSEWHERE`, `BLOCK_SALES`, `REJECT`), exactly as the legacy quantity flow. The transaction also conditions on `claimedPeriodQuantity` being unchanged so a concurrent sale cannot slip through.
- The obligation check is pluggable (`SupplyReductionValidator`). Phase 1 uses `legacyObligationValidator`; Phase 2 replaces it with Availability's per-date validation (contract below).

## Events

Contracts: `libs/event-platform/src/core/contracts/vendor-capacity-commitment.events.ts`.

| detail-type | When |
|---|---|
| `VendorCommitmentActivated` | Accept (version 1) |
| `VendorCommitmentUpdated` | Approved change (version n+1) |
| `VendorCommitmentCancelled` | Approved cancellation |

- `eventVersion` `1.0.0`, source `vendor-service`, bus `VendorEventBus`.
- Payload = full supply snapshot (`VendorCommitmentSupplySchema`, strict) + `previousCommitmentVersion`, `changeKinds`, `changeRequestId?`, `actorId`, `occurredAt`. No held/sold/available values.
- `eventId` = deterministic hash of commitmentId + version; `idempotencyKey` = `VendorCommitment:{commitmentId}:{version}`. Consumers dedupe on either. Delivery is at-least-once; order per commitment follows `commitmentVersion`.
- `correlationId` from the request context (set by the API handler wrapper) or generated, stored on the outbox row and carried in `meta`.

### Outbox delivery

No dual write: the outbox row is in the same transaction as the commitment.

1. The existing single vendor-table stream consumer (`onVendorEmailVerificationRequested`, handler `createVendorTableStreamHandler`) has an added filter for `INSERT` of `CapacityCommitmentOutboxEvent` and routes those records to the outbox publisher; profile work is unchanged. Batch 10, bisect, 3 retries, `ReportBatchItemFailures`; outbox publishing stops at the first failure to preserve version order. Exhausted batches go to the existing stream DLQ, now alarmed (`…-vendor-table-stream-dlq`). The table keeps exactly one stream consumer.
2. `capacityCommitmentOutboxReplay` — every 5 minutes republishes rows still pending after 5 minutes (C4, 50 per run). Throws when rows remain unpublished → alarm `…-capacity-commitment-outbox-replay-errors`.
3. Publishing a row already `published` is skipped; `markPublished` is conditional on `pending`.

## APIs

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/capacity-proposals` | admin | + `capacityTerms` |
| POST | `/vendors/{vendorId}/capacity-proposals/{proposalId}/counter` | vendor | + `crewIds` |
| POST | `/vendors/{vendorId}/capacity-proposals/{proposalId}/accept` | vendor | + `crewIds` |
| GET | `/capacity-commitments/{commitmentId}` | admin or owning vendor | + `schemaVersion`, `commitmentVersion`, `capacityPoolId`, `capacityTerms`, `capacitySummary` |
| GET | `/capacity-commitments/{commitmentId}/revisions` | admin or owning vendor | new; empty for legacy |
| GET | `/capacity-commitments/{commitmentId}/revisions/{commitmentVersion}` | admin or owning vendor | new; immutable |
| POST | `/vendors/{vendorId}/capacity-change-requests` | vendor | + `requestedTerms`, `requestedEffectiveTo`, `cancel` |
| Lambda | `getCapacityCommitmentSupply` | IAM invoke only | by `commitmentId` (+`commitmentVersion`), `capacityPoolId` or `vendorId`; returns `{schemaVersion, supply, legacy}` |

`lookupCapacityCommitments` output is unchanged for both schema versions.

## Migration

`apps/vendor-service/src/scripts/report-crew-minute-migration.ts` is read-only (no `--apply`). It queries GSI1 and classifies each commitment as `crewMinute`, `inactive`, or `requiresOperationalReview` with reasons (`legacyQuantityNotConvertible`, `noCrewsAssigned`, `noTimezone`, `hasSoldObligations`, `missingOfferingId`, `everyDayImplicit`). Legacy quantities are reported as-is — never multiplied by 30 or by a duration. Operations re-issue reviewed rows as crew-minute proposals; legacy rows and their sold records stay in place.

## Phase 2 contract (Availability)

- Subscribe to `VendorCommitment*` events; dedupe by `idempotencyKey`; ignore versions ≤ the last applied version per `commitmentId`.
- Rebuild or backfill from `getCapacityCommitmentSupply` (current) or with `commitmentVersion` (immutable revision).
- Implement `SupplyReductionValidator.obligationsAtRisk({commitment, obligations, reducesSupply, cancel, requestedQuantity})` → `Promise<boolean>` backed by Availability's per-date, per-crew holds and sales, to replace `legacyObligationValidator`. Phase 2 may widen the input with before/after supply states.
- Treat `salesBlocked: true` as "no new sales" for the commitment.
- Do not derive capacity from legacy `quantity` for `schemaVersion` 1 rows without operational review.
