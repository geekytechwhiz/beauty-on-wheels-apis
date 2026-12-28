# Migration, testing and manual DEV journey

## 1. Migration

No data migration is required, and none was run. New fields are optional and new records start with the first save.

| Existing data | After deployment |
|---|---|
| Packages without dates | Evergreen |
| Open sales controls | Keep selling. Readiness shows `notEvaluated` until the control is next saved |
| Existing plans and visits | Unchanged, including purchased price |
| New plans on the old engine | Month-end cycles end on the last valid day instead of spilling into the next month |
| Prices saved as paise, such as `64900` | Would charge ₹64,900. The owner must correct them in the Admin Portal |

**Before deployment, read only:** list published packages and look for prices that are 100 times too high, and list open sales controls whose commitment days do not match the package. Both are visible in the Admin Portal. DEV data was not inspected.

**Moving communities from the old engine to V2** uses the existing tools and runbook: [capacity-activation-runbook.md](../services/availability-service/capacity-activation-runbook.md). It covers the dry run, record mapping, shadow comparison, ambiguous records and reconciliation. The runbook says the Booking export of old obligations is not yet built, so communities with paid plans on the old engine cannot be migrated today. Fresh communities can be activated.

**Switches**

| Setting | Service | Default |
|---|---|---|
| `CAPACITY_ENGINE` | Booking | `legacy` |
| `CAPACITY_RESERVATION_MODE` | Availability | `disabled` |
| `PACKAGE_AVAILABILITY_MODE` | Catalog | `off` |
| `CAPACITY_MAX_FUTURE_START_DAYS` | Availability, Catalog, Booking | `7`, keep equal |
| `CAPACITY_HORIZON_MONTHS` | Availability | `6` |
| `PLAN_QUOTE_TTL_SECONDS` | Booking | `600` |
| `PLAN_RENEWALS_ENABLED` | Booking | `true`; affects V2 plans only |
| `RENEWAL_LEAD_DAYS` | Booking | `3` |
| `RENEWAL_GRACE_DAYS` | Booking | `3` |

**Deployment order:** Availability, Catalog, Booking. Booking calls the new Availability function, so it must go last.

**Rollback:** redeploy the previous version in reverse order. New fields and rows are ignored by the old code. Sales controls saved without a vendor stay hidden from customers. Do not switch a community back to the old engine after its first V2 sale; the runbook refuses it.

## 2. Test results

| Suite | Before | After | New failures |
|---|---|---|---|
| Availability | 408 pass | 419 of 419 pass, on DynamoDB Local | 0 |
| Service Catalog | 194 pass | 238 of 238 pass | 0 |
| Booking | 423 pass, 3 fail, 39 not run | 520 pass, 3 fail, on DynamoDB Local | 0 |
| Vendor | 483 pass, 120 fail | 483 pass, 120 fail | 0 |
| Partner BFF | 74 pass | 74 pass | 0 |
| Event platform | 179 pass, 2 fail, 1 suite does not start | Same | 0 |

- The failing tests are the same ones as before. The 3 in Booking expect the price check that was turned off on purpose.
- **Type check:** no new errors. Existing errors remain in every service.
- **Lint:** Availability is unchanged. Catalog has one more error and Booking a few more, all the "unused variable" pattern these repositories already use to strip keys.
- **Packaging, offline:** Availability 352, Booking 488 and Catalog 227 of 500 CloudFormation resources. Vendor could not be packaged offline because it needs AWS sign-in; its code was not changed.
- Load and race tests run on one machine. They are not evidence of AWS throughput.

## 3. Acceptance coverage

| Group | Covered by automated tests | Not covered |
|---|---|---|
| Packages P01–P08 | P01–P07 new. P08 by existing plan snapshot tests | |
| Sales S01–S08 | S01, S03, S04, S05, S07 new. S02 with P03. S08 new | S06 has no dedicated test |
| Days and dates R01–R15 | R01–R08, R13 new. R09, R10, R11, R15 by existing Availability tests | R14: visits are spread evenly, but there is no weekly maximum |
| Inventory I01–I14 | Existing Availability tests | |
| Discovery and quotes Q01–Q12 | Q01, Q06–Q10, Q12 new. Q02–Q05 by existing discovery tests | Q11 is documented and tested within Booking and Catalog, not end to end |
| Reservations A01–A12 | Existing reservation and load tests | |
| Payments and visits B01–B14 | Existing checkout and transfer tests | B09 and B10 not tested across services |
| Renewal N01–N10 | N03–N10 new. N01, N02 by existing tests | Not run against the real payment provider |
| Migration M01–M12 | Existing activation and authorization tests | M04: units documented; stored DEV data not checked |
| Reliability L01–L10 | Existing tests | AWS load not tested |

## 4. Manual DEV journey

Run only after an approved deployment. Create all data through the portal and apps, or with your own Postman run. Settings and activation are in [capacity-v2-dev-runbook.md](../services/availability-service/capacity-v2-dev-runbook.md); requests are in `postman/collections/capacity-v2-dev-e2e/`.

| Step | Do | Expect | Postman |
|---|---|---|---|
| 1–3 | Admin creates Weekend Full Wash: monthly, 4 visits, SAT and SUN, no end date, price `649` | Draft saved | S04 |
| 4 | Publish | Published | S05b |
| 5–6 | Open sales with no vendor | Saved, readiness `noVendorCommitment`, customers do not see it | S06 |
| 7–10 | Create and approve vendor, onboard, add staff and crew | Vendor active and online | S07–S10 |
| 11–12 | Send a weekend proposal; vendor accepts | Commitment active | S11, S12 |
| 13 | Wait for inventory | Six months of dates | S14 |
| 14 | Link vendor and commitment to the sales control, then activate V2 for the community | Readiness `compatible`, engine `v2` | S15 |
| 15–16 | Customer adds a vehicle and opens packages | Weekend Full Wash is listed | S17, S18 |
| 17–18 | Choose Saturday and ask for a quote | Four Saturdays | N9a |
| 19–20 | Create the plan and start payment | All capacity held before payment | S20, S21 |
| 21–23 | Pay | 4 paid visits, 20 reserved for renewal | S22–S24 |
| 24–27 | Manager assigns the crew; staff completes a visit, then repeats the call | One visit used once | S25–S28 |
| 28–29 | Close sales and try to buy | Purchase refused | S15a with `enabled: false` |
| 30 | Open the paid plan | Visits still scheduled | |

The collection's sample package runs every day. For the weekend journey change its days to SAT and SUN and its price to 649.

| Negative scenario | Expect | Postman |
|---|---|---|
| Weekday package linked to a weekend commitment | 409 `INCOMPATIBLE_SERVICE_DAYS` when sales open | |
| Chosen day is full | 409, other days listed when available | |
| Failed payment | Capacity returned | N1 |
| Two customers want the last place | One succeeds | N3 and runbook section 5 |
| Vendor reduces hours | Conflict shown, paid visits kept | N8 |
| Inventory not ready | Not purchasable | |
| Quote reused, or used by someone else | 409, 404 | N9c, N9d |
| Auto-renewal turned off twice | Same result, paid visits kept | N9h |
