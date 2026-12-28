# Assessment and impact

## What existed

| Area | Finding | Decision |
|---|---|---|
| Team | `Crew` in Vendor already had members, status and an optimistic revision, but needed two members and had no dates | Reused. A team is a crew. No second entity |
| Commitment supply | Versioned crew-minute commitments with immutable revisions and an outbox | Reused. A `workforce` block was added |
| Inventory | Availability builds dated buckets six months ahead, one lane per crew | Reused. A workforce commitment gets one lane per person |
| Reservation | Hold, confirm, release, renewal, transfer, recovery, reconciliation | Reused unchanged, plus a daily limit per commitment |
| Overlap check | Only crew against crew, on dates and hours | Extended to people, equipment, travel time and working hours |
| Visit allocation | V2 visits knew the sold crew, but a manager still had to assign them | Now assigned when the visit is created |
| Execution | Any active member of the crew could start a visit | A shared queue with a conditional claim |
| Evergreen packages and sales controls | Built on 25 December | Reused |
| Evergreen supply | A commitment needed an end date | Now optional for team supply |
| Staff leave | Owned by Availability | Stays there |

## Legacy code still in use

- Crew-unit commitments (`capacityTerms` without `workforce`) keep working. A crew then works as one unit.
- Quantity-only commitments, `/vendors/{vendorId}/slots` and the older reservation routes serve communities that are not on V2.
- `/reassign` remains for exceptions.

## Impact by service

| Service | Change | Resources in CloudFormation |
|---|---|---|
| Vendor | Default team, dated membership, work schedules, coverage, overlap engine, feasibility, proposal acceptance, change requests, sales stop on suspension, migration script. 16 routes on one Lambda, 2 feasibility routes | Not measured with nested stacks, see [deployment](migration-and-deployment.md) |
| Availability | A lane per person, daily commercial limits, moving work to colleagues, shortage event, 3 admin routes, 1 internal function | 378 |
| Booking | Automatic assignment, claim and release, queue state, one-person crews, backfill script | 497 |
| Service Catalog | `requiredWorkers` per included service | 236 |
| Partner BFF | `GET /partner/{vendorId}/capacity` | 52 |
| Event platform | `workforce` block in the commitment event, `CapacityShortfallDetected` | library |
| Identity, User | None | none |

The limit is 500 resources in one stack. Booking has three left, so its next feature needs a split first.

## Impact on the Admin Web

| Screen | Change |
|---|---|
| Partner details | New tab "Workforce & schedules": counts, minutes, week timeline, coverage, teams and people, planning limits, history |
| Capacity | New tabs "Daily capacity", "Shortages", "Community schedules" |
| New proposal | Supply by team, visit window, "Until discontinued", feasibility check |
| Proposal details | "Teams that can do this now" |
| Package form | "People per visit" and "Until discontinued." |
| Lists with dates | An empty end date reads "until discontinued" |
