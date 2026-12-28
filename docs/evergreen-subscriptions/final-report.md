# Final report: evergreen subscriptions, rolling washes and Capacity V2

27 December 2026. Working tree on branch `code-gen`. **Nothing was committed, pushed or deployed. No DEV data was read or changed, and no client code was changed.**

## Executive summary

- **The administrator's package settings decide what a customer gets.** Each included service has either a fixed number of washes or a weekday rule. There is no global rule, and the price does not follow the number of washes.
- **A subscription has no end date while it renews.** It keeps its own versioned copy of the rules it was bought under.
- **Six months of crew time are reserved, and only 30 days of visits are written.** A background worker adds the rest as dates come near.
- **Crews are assigned automatically** from committed crew minutes. The manager sees 14 days of work and the problems that need a person.
- **Only paid visits are executable.**
- **New actions:** cancel a plan, change its weekdays, list plans that need attention, and move older V2 plans over with a script that can be undone.

It applies to communities on Capacity V2. The legacy engine stays the default and unchanged.

## Architecture changes

| Before | Now |
|---|---|
| One count per service | Fixed count or weekday rule per service |
| All visits written at purchase | Written when the date is within 30 days |
| No history of the rules bought | Versioned copy on the subscription |
| Extension failed quietly | Exception with the affected dates, retried daily |
| Only auto-renewal off | Also cancellation and change of days |

## Service changes

| Service | Changes | New entities | Changed APIs | Changed events |
|---|---|---|---|---|
| Service Catalog | Rule per service and its validation | None, a field on the package | `POST` and `PATCH /admin/packages`, package responses | None |
| Availability | Planning by rule, crew preference, plan release, schedule revision | None | Internal only | None |
| Booking | Rolling generation, cancellation, change of days, exceptions, migration | Schedule, schedule revision, plan exception, change outbox | `PATCH /customer-plans/{planId}` new; quote, plan, visits and admin list extended | `CustomerPlan.Cancelled`, `CustomerPlan.ScheduleChanged` |
| Partner BFF | Manager outlook | None | `GET /partner/{vendorId}/manager/outlook` new | None |

## Capacity V2 reuse

Inventory, holds, confirmation, renewal, audit and crew rules are reused. The date planner, allocation planner, quote, extension and plan release were extended. `schedule-revision.service.ts` is the one new Availability component. Nothing was replaced. Details: [architecture.md](architecture.md#5-capacity-v2-integration).

## Data model changes

Three new record types in Booking's table on existing indexes, one outbox type, and optional fields. No table or index was added and nothing needs a backfill. Keys: [data-events-apis.md](data-events-apis.md#1-dynamodb-records).

## Testing results

| Service | Passed | Failed | Failed before this work | Type check of source | Packaging |
|---|---|---|---|---|---|
| Booking | 599 | 3 | Same 3 | 14 errors, all older | Pass, 495 resources |
| Availability | 459 | 0 | 0 | Clean | Pass, 369 |
| Service Catalog | 260 | 0 | 0 | 4 errors, all older | Pass, 227 |
| Partner BFF | 81 | 0 | 0 | Clean | Pass, 58 |
| Event platform library | 179 | 2, and 1 suite does not start | Same | Not run separately | Not applicable |
| Vendor, unchanged | 549 | 109 | Same 109 | Not run | Not run |

- Booking's 3 failures are the price checks switched off on purpose in `create-booking.ts`.
- Two Booking load tests are skipped in a normal run. They were run separately and passed: [operations.md](operations.md#4-performance).
- Lint reports errors in changed files, mostly unused destructured names and direct DynamoDB use in tests. There was no lint baseline, so old and new ones are not separated.
- Type checks of test files show errors in four services that were not compared with the starting state. The new test files have none.

## Acceptance criteria

93 PASS, 0 FAIL, 1 BLOCKED (refund, no policy), 3 NOT_EXECUTED (DEV data, IAM on AWS, queue behaviour on AWS). The 25-step scenario passed on real Booking and Availability code. Its Catalog and Vendor steps were tested in those services, not in the same chain. Full list: [acceptance.md](acceptance.md).

## Remaining risks and decisions

**Business decisions**

1. **Refund for unused paid washes after an immediate cancellation.** Until decided, the plan ends, nothing is refunded and an exception asks a person.
2. **First wash on the day of a late booking.** The new code behaves like the old: a booking at 10:29 PM can get a wash that same morning, already past. This was reproduced on V2 and left unchanged.
3. **Packages with more fixed washes than service days.** A package with 10 monthly washes on weekends can no longer be published, because the shortest month has 8 weekend days. One already published stays on sale, but V2 refuses the purchase when a cycle is too short. Choose 8, add days, or use "every service day".

**Deviations**

- `CAPACITY_HORIZON_MONTHS` keeps its name instead of the brief's `CAPACITY_RESERVATION_HORIZON_MONTHS`.
- A customer cannot move a single V2 visit; the vendor's existing move flow does that.
- `PATCH` relies on repeatable requests instead of an idempotency key.

**Technical debt**

- Booking has 5 CloudFormation resources left. Split the stack before adding routes.
- Alarms on generation lag and open exceptions are recommended but not added, for the same reason.
- Many buyers in the same second may see "not available" while places remain. A second try succeeds.
- The two new events have no consumer yet.

**Migration blockers**

- Communities with paid plans on the legacy engine cannot move to V2 until Booking's obligation export exists. This was known before.

**Before deployment**

- Review the diff, which also holds earlier uncommitted work and the separate duplicate-booking fix.
- Deploy in this order: Availability, Catalog, Booking, Partner BFF.
- Decide about the disabled price checks before taking real money.

**Assumptions**

- One customer day choice applies to the whole package.
- Alternate weeks count from the plan's first day.
- New days start with the next cycle that has not begun.
- A started visit is finished after cancellation.

## Readiness

| Target | Decision |
|---|---|
| Local implementation | READY |
| DEV integration | READY to deploy after approval; nothing verified on AWS yet |
| Admin Web integration | READY to build. The package form needs the rule fields |
| Partner App integration | READY to build. The staff app needs no change |
| Customer App integration | READY to build. Needs several-day choice and `includeProjected` |
| Production deployment | NOT READY: needs DEV verification, the refund decision, the price checks, and a V2 rollout per community |
