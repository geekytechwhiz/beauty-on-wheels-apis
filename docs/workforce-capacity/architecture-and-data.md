# Architecture and data

## Target architecture

```mermaid
flowchart LR
  Admin[Admin Web] --> V[Vendor]
  Admin --> C[Service Catalog]
  Admin --> A[Availability]
  Admin --> B[Booking]
  Partner[Partner App] --> BFF[Partner BFF]
  Partner --> V
  Partner --> B
  Customer[Customer App] --> C
  Customer --> B
  BFF -->|IAM| A
  V -->|visit duration, workers| C
  V -->|is sold work at risk?| A
  V -->|VendorCommitment events, outbox| EB((EventBridge / SQS))
  EB --> A
  A -->|CapacityShortfallDetected| EB
  A -->|package requirements| C
  B -->|quote, hold, confirm, release| A
```

| Service | Owns |
|---|---|
| Vendor | Teams, membership, work schedules, coverage, proposals, commitments, overlap decisions |
| Availability | Staff leave, dated minutes per person, holds, sales, renewals, shortages |
| Service Catalog | Packages, visit duration, workers per visit, sales controls |
| Booking | Plans, visits, the team queue, execution |

## From proposal to visit

1. An administrator sends a proposal. The feasibility route shows which teams fit.
2. The partner accepts. Vendor reads its state, checks everything again and writes coverage, commitment, revision, audit row and event in one transaction.
3. Availability turns the event into minutes per person and day for six months.
4. A customer buys. The planner picks people with free minutes on every date. Hold, payment and confirmation work as before.
5. Booking creates each visit already assigned to the team. Members claim or start it.
6. A change in people republishes the commitment. Availability rebuilds future days, moves paid work to colleagues of the same team and reports what does not fit.

## Capacity rule

A person's sellable minutes are the coverage window cut by their hours, breaks and leave, times the planned use (80% by default). A visit is never split between people.

Three people, 180 minutes, 80%: 432 minutes together, 43 visits of 10 minutes in theory, **42 in practice** (14 each). Only the 42 can be sold. Packages in the same hours share these minutes. Each commitment also has its own limit of visits per day.

## Overlap rule

| Case | Result |
|---|---|
| Same team, same community, same hours | Allowed, minutes are shared |
| Same team, two communities, any overlap | `TEAM_COMMUNITY_OVERLAP` |
| Gap shorter than the travel buffer (30 minutes by default) | `INSUFFICIENT_TRAVEL_BUFFER` |
| Two teams share a person at the same time | `STAFF_SCHEDULE_OVERLAP` |
| Two teams share equipment (`equipmentIds`) at the same time | `EQUIPMENT_SCHEDULE_OVERLAP` |
| A person exceeds the daily or weekly limit | `STAFF_WORKING_HOURS_EXCEEDED` |
| Community not approved | `COMMUNITY_NOT_APPROVED` |
| Too few people for the visits | `INSUFFICIENT_WORKFORCE` |
| A change leaves too little for accepted commitments | `COMMITTED_CAPACITY_SHORTFALL`, a warning |

The check compares real times, including overnight windows and time zones. It works on the weekly pattern, so it also finds conflicts years ahead.

## Which team is chosen

Teams without conflicts, in this order: the default team, a team that already has fitting coverage, the most free minutes, then the team ID.

## Stopping things

| Action | New sales | Paid visits | Commitment |
|---|---|---|---|
| Pause or close a sales control | Stop | Kept | Kept |
| Suspend coverage | Stop | Kept | Kept |
| Suspend the vendor or withdraw the community approval | Stop | Kept | Kept |
| End a commitment (change request) | Stop | Checked first | Ends |
| Terminate coverage | n/a | n/a | Refused while a commitment uses it |
| Cancel a plan or a visit | No effect | Only that plan or visit | Kept |

## Entities

**Vendor table.** The partition key is `VENDOR#{vendorId}` for each row below.

| Entity | SK | Content |
|---|---|---|
| Crew (extended) | `CREW#{crewId}` | `members[]` with `staffId`, `effectiveFrom`, `effectiveTo`; `isDefault`; `equipmentIds`; `staffIds` is today's list, kept for old readers |
| Staff (extended) | existing | `workSchedule` (days, hours, breaks, limits), `offeringIds` |
| Team coverage (new) | `TEAM_COVERAGE#{coverageId}` | Team, community, days, hours, dates, status, `version` |
| Workforce settings (new) | `WORKFORCE_SETTINGS` | Travel buffer, planned use, daily and weekly limits |
| Workforce change (new) | `WORKFORCE_CHANGE#{time}#{id}` | Append-only audit: who, what, why, commitments affected |
| Commitment (extended) | existing | `capacityTerms.workforce`: coverage, team, members, `maxVisitsPerDay`; `salesBlockedByCoverage` |

The default team ID is derived from the vendor ID, and the vendor and its team are created in one transaction. A second default team cannot appear.

**Availability table.** Buckets keep their key. `crewId` holds the team and `laneId` the staff ID. New row: `COMMERCIAL#{date}#{commitmentId}` in the bucket's pool and month partition, with the visits used that day.

**Booking table.** A visit gains `claims[]` and `requiredWorkers`. Claims, releases and joins are rows in the existing assignment history.

An open end is stored as `9999-12-31` in commitments and events. APIs return `null`.

## Access patterns

No new index and no table scan in any request.

| Need | Access |
|---|---|
| Teams, staff, coverage, settings of a vendor | Vendor partition, by SK prefix |
| Default team of a vendor | Read by derived key |
| Staff of a team on a date | `members[]` on the team row |
| Coverage of a community, all vendors | Existing GSI3, community partition, SK begins with `TEAM_COVERAGE#` |
| History of changes | Vendor partition, `WORKFORCE_CHANGE#`, newest first, paged |
| Commitments by community and package | Existing GSI3 |
| Minutes by pool and date | Bucket partition (pool and month), SK range |
| Visits used against a commercial limit | Same partition, `COMMERCIAL#{date}` |
| Shortages by vendor, community or platform | Existing conflict rows |
| Team queue by date | Existing vendor visit index |

## Concurrency

- **Vendor.** The `CAPACITY_LEDGER` row is the lock. It is read first, strongly consistent, and replaced conditionally in every transaction that changes teams, schedules, coverage or commitments. If two requests decide on the same state, one fails and is checked again on fresh data, four times at most. GSI reads are never used to decide.
- **Availability.** Conditional updates on each person's minutes and on the daily limit, in the same transaction chunk. Long reservations use several chunks with compensation. This is not atomic across transactions, and the `HELD` state makes that explicit.
- **Booking.** Claims and starts are conditional on the version of the visit.

One change can update about 30 commitments. Above that the service answers `WORKFORCE_CHANGE_TOO_LARGE`.

## Events

| Event | Change |
|---|---|
| `VendorCommitmentActivated`, `VendorCommitmentUpdated`, `VendorCommitmentCancelled` | Optional `workforce` block. `effectiveTo` may be `9999-12-31`. The schema is strict, so **Availability must be deployed before Vendor** |
| `CapacityShortfallDetected` 1.0.0 (new) | Pool, vendor, community, team, date, missing minutes, affected visits. One event per detected amount, retried until published. No consumer yet |

Envelope, idempotency, dead-letter queue, replay and reconciliation are the existing ones.

**Difference from the brief.** Events such as `TeamMembershipChanged` or `TeamCoverageCreated` were not added, because nothing would consume them. Each change has an audit row and republishes the affected commitment.

## Logs and alarms

New structured log events: `workforce_changed`, `workforce_change_contention`, `workforce_rebalanced`, `workforce_rebalance_failed`, `capacity_shortfall_publish_failed`. They carry vendor and correlation IDs, and no names or phone numbers. The existing alarms on the commitment dead-letter queue and the inventory workers cover the new work. **No new alarm or metric was added** for shortages or contention.
