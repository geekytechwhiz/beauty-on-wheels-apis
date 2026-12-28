# Test results

26 December 2026, on a copy of the working tree. Persistence and concurrency tests ran on DynamoDB Local. **Nothing ran on AWS.**

## Suites

| Project | Passed | Failed | New failures | Type errors, now / before |
|---|---|---|---|---|
| Vendor | 549 | 109 | 0 | 21 / 26 |
| Availability | 441 | 0 | 0 | 0 / 0 |
| Booking | 539 | 3 | 0 | 15 / 31 |
| Service Catalog | 239 | 0 | 0 | 4 / 6 |
| Partner BFF | 77 | 0 | 0 | 0 / 0 |
| Event platform | 179 | 2 | 0 | 0 / 0 |
| Admin Web | 257 | 0 | 0 | 0 / 0 |

- The 109 Vendor failures existed before (117 then). They come from tests that lag behind the sign-in and ownership code. They hide real regressions in those areas and should be repaired.
- The 3 Booking failures expect the price check that is switched off on purpose in `create-booking.ts`.
- Admin Web lint has no errors, and its production build passes. In the backend, some changed files still have older lint errors about unused variables. This work adds six of the same kind, for underscore-prefixed names.
- The new Admin screens were opened in Chrome with test data at desktop width. They were not opened against a real backend.
- Both migration scripts ran from the command line against DynamoDB Local: dry run, apply and repeat, and for the Vendor script also rollback.

## Acceptance scenarios

| # | Scenario | Test |
|---|---|---|
| 1 | One team, two communities, same window | `team-overlap.spec` 3; `workforce.dynamo.spec` "never two at once" |
| 2 | Independent teams | `team-overlap.spec` 7 |
| 3 | Different dates | `team-overlap.spec` 6; `workforce.dynamo.spec`, Saturday case |
| 4 | Separate hours with travel time | `team-overlap.spec` 5 |
| 5 | Partial overlap | `team-overlap.spec` 4 |
| 6 | Shared person | `team-overlap.spec` 8; `workforce.dynamo.spec` "one person may serve two teams" |
| 7 | Different window IDs, overlapping times | `team-overlap.spec` compares hours only, never IDs |
| 8 | Travel buffer too short | `team-overlap.spec` 5 |
| 9 | Conflict of open-ended schedules | `team-overlap.spec` 9 |
| 10 | Overnight windows | `team-overlap.spec` 10 |
| 11 | More people, more capacity | `workforce-capacity.flow.spec` "membership dates"; `workforce.dynamo.spec` "people join" |
| 12 | Fewer people | Same two tests |
| 13 | Absence | `workforce-capacity.flow.spec` "declared leave" |
| 14 | Packages share people | `workforce-capacity.flow.spec` "counts the members once"; `workforce.dynamo.spec` "second package" |
| 15 | Commercial limits | `workforce-capacity.flow.spec` "each package limit" |
| 16 | 42, not 43 | `workforce-capacity.flow.spec` first test; `workforce.dynamo.spec` "previews 42" |
| 17 | Paid visits survive | `workforce-capacity.flow.spec` "keeps every paid visit" |
| 18 | Shortage event | Same test, and "retries the shortage event" |
| 19 | Overlapping windows add nothing | `workforce-capacity.flow.spec` "windows only overlap partly" |
| 20 | Competing acceptances | `workforce.dynamo.spec` "two concurrent acceptances" |
| 21 | Competing purchases | `workforce-capacity.flow.spec` "never sells the last minutes"; reservation P3-T28 |
| 22 | Duplicate event | `capacity-inventory.flow.spec` P2-T33 |
| 23 | Duplicate payment | `plan-checkout-v2.flow.spec`, client confirm and webhook |
| 24 | Competing claims | `visit-transfer.flow.spec` "shared team queue", five members at once |
| 25 | Membership against coverage | `workforce.dynamo.spec` "whichever comes second is refused" |
| 26 | Customer joins the team by itself | `plan-checkout-v2.flow.spec` E2E, visits are created assigned |
| 27 | Preferred days | `plan-checkout-v2.flow.spec` "chosen day"; Catalog `evergreen-packages.flow.spec` |
| 28 | One date is full | `plan-checkout-v2.flow.spec` EG-Q12 |
| 29 | Horizon rolls on | `capacity-inventory.flow.spec` P2-T44 |
| 30 | Renewals | `renewal-capacity.flow.spec`, `renewal-extension.flow.spec` |
| 31 | Stopped sales keep visits | `workforce.dynamo.spec` "suspending coverage" and "suspended vendor"; P2-T38 |
| 32 | Recoverable failure | `capacity-reservation.flow.spec` P3-T25, T33, T34; checkout recovery tests |
| 33 | Partner details | `WorkforcePanel.spec` "shows people, teams" |
| 34 | Community coverage | `CapacityViews.spec` "teams of every partner" |
| 35 | Feasibility and conflicts | `ProposalFormPage.spec`, team supply; `Proposals.spec` |
| 36 | Package without an end | `CatalogFlow.spec`; Catalog EG-P01 |
| 37 | Sales control without an end | `SalesControls.spec` "opens sales" sends no end |
| 38 | Capacity from the backend | `CapacityViews.spec` "minutes by day" |
| 39 | Calendar | Same test, people of a team |
| 40 | Shortage details | `CapacityViews.spec` "lists shortages" |
| 41 | Unauthorized actions | `workforce.dynamo.spec` "refuses callers"; `capacity-admin.spec`; Partner BFF spec; `staff-visit-security.spec` |
| 42 | Cache refresh | `WorkforcePanel.spec` reads the summary again after a write |
| 43 | Loading, empty, error | `WorkforcePanel.spec` empty and failure cases; retry test in `Proposals.spec` |

## The full journey

Each step is tested, and the handover between services is tested where the format matters: a commitment event that Vendor really wrote is fed to Availability, which then sells exactly 20 visits, the limit in the proposal. **The journey has not run in one piece across deployed services.** That needs DEV.
