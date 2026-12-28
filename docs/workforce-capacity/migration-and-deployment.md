# Migration and deployment

## Migration

Two scripts. Both only report unless `--apply` is given, and `--apply` needs the table name twice.

```sh
# 1. Default teams and dated membership
pnpm exec tsx apps/vendor-service/src/scripts/migrate-workforce-capacity.ts --table <vendor table> --out report.json
pnpm exec tsx apps/vendor-service/src/scripts/migrate-workforce-capacity.ts --table <vendor table> --apply --confirm-table <vendor table> --out applied.json [--vendor <id>]
pnpm exec tsx apps/vendor-service/src/scripts/migrate-workforce-capacity.ts --table <vendor table> --rollback applied.json --confirm-table <vendor table>

# 2. V2 visits that were sold before automatic assignment
pnpm exec tsx apps/booking-service/src/scripts/assign-allocated-visits.ts --table <booking table> [--apply --confirm-table <booking table>]
```

The scripts scan the table. Run them when traffic is low.

| Data | Treatment |
|---|---|
| Crews | Kept. One per vendor is marked as default |
| Vendors without a crew | Get a default team without people |
| Members | Belong to the team since the crew was created |
| Commitments, revisions, buckets, reservations, plans, visits | Not touched by the first script |
| Unassigned V2 visits | Assigned to the crew that was sold. A manager's own removal is respected |

**Commitments are not converted.** Turning a crew-unit commitment into team supply changes what a partner agreed to. The report lists candidates to re-issue as team proposals. Until then both kinds work side by side, and one team cannot hold both in the same hours.

Exceptions in the report: unknown or inactive members, teams without active people, commitments with several crews, commitments without crew terms, and people who are already booked twice.

## Before anything else

The event library changed, and the services read its built output, which is not in git. Build it first on every machine:

```sh
pnpm exec nx build event-platform
```

Without this, tests, type checks and packages use the old event contract.

## Order of deployment

1. **Availability.** It must understand the new event first.
2. **Service Catalog.**
3. **Vendor.**
4. **Booking.**
5. **Partner BFF.** Its function name for Availability is fixed to the DEV region prefix, like the existing ones.
6. **Admin Web,** with `VITE_AVAILABILITY_BASE_URL` set.
7. Migration dry run, review of the report, then apply.
8. Backfill of visits.

There is no new feature flag. Team supply starts only when somebody sends a proposal with `capacityMode: WORKFORCE_BASED`. The V2 switches decide, as before, if that supply can be sold.

## Checklist

| Item | State |
|---|---|
| Unit, integration and concurrency tests | Done, see [test results](test-results.md) |
| Packaging of Availability, Booking, Catalog, Partner BFF | Done offline |
| **Packaging of Vendor** | **Open.** Its stack-splitting plugin needs AWS access. Unsplit it has 545 resources (499 before), so it depends on the split. Package it with DEV credentials and check that each stack stays below 500 before deploying |
| Vendor template size | 1.01 MB unsplit. CloudFormation allows 1 MB for one template |
| OpenAPI and Postman | Regenerated |
| Migration dry run on DEV | Open, needs approval |
| Smoke test on DEV | Open, needs approval |
| `CapacityShortfallDetected` consumer | None. The Admin Web reads shortages from the API |
| Alarms for shortages and contention | Not built |

## Smoke test after deployment

Use records whose names start with "TEST".

1. Create a vendor and see its default team.
2. Add three people. Approve a community.
3. Send a team proposal without an end date and run the check. Accept it as the partner.
4. See minutes under Capacity, Daily capacity.
5. Buy a plan with a sandbox payment. See the visits in the staff queue.
6. Claim one visit with two staff users at once. One must get 409.
7. End one person's membership. See the minutes drop.

## Rollback

- **Code:** deploy the previous version in reverse order. Rolling back was not rehearsed, so try it on DEV first.
- **Before rolling back Availability,** end or cancel team commitments. The old version refuses their events, which then wait in the dead-letter queue.
- **Data:** run the first script with `--rollback`. It skips teams that were edited since.

## Retiring old endpoints

Nothing was removed. Each step needs proof from access logs that no client calls the route.

| Route | Replaced by | Can go when |
|---|---|---|
| Capacity by crew units in proposals | `capacityMode: WORKFORCE_BASED` | Every commitment in the migration report was re-issued or ended |
| `staffIds` in crew writes | `/members` routes | The Partner App uses the member routes |
| `/vendors/{vendorId}/slots`, `/slots/{slotId}` | Capacity V2 | Every community is on V2 and old bookings are finished |
| Quantity-only commitments | Team commitments | Same as above |
| Baseline capacity estimate in vendor onboarding | Workforce summary | The onboarding form no longer asks for it |
