# Evergreen packages and Capacity V2: Phase 0 assessment

Assessed 25 December 2026 on branch `code-gen` at `4ce219df`, including the uncommitted Phase 8.4 work in the tree. The review read source, configuration and tests. The deployed DEV state was not inspected because the AWS account requires an MFA session, so every statement about DEV is marked NOT_VERIFIED.

## 1. Summary

Capacity V2 is real and mostly complete, but it is switched off by default. Booking creates new plans on the legacy slot engine unless `CAPACITY_ENGINE` is set to `scoped` or `v2`.

`preferred_days_not_covered` comes from the legacy engine only. The day comparison itself is correct. The failure happens because nothing compares the package's days with the vendor's days until the customer presses Pay.

Packages and sales controls already have no mandatory end date. The real gaps are: a sales control cannot exist before a vendor commitment, there is no customer-facing schedule quote, there is no process that renews subscriptions, and two date engines give different results.

Two items need a decision before real money is taken: the unit in which package prices are stored, and a price check that is currently commented out.

## 2. Root cause of `preferred_days_not_covered`

| Question from the brief | Answer | Evidence |
|---|---|---|
| Legitimate incompatible configuration? | Yes. A Monday to Friday window against a Saturday and Sunday commitment has no common day. | `vendor-service/src/domain/capacity-commitment.ts:454` |
| Incorrect day normalisation? | No for valid values: MON maps to MONDAY. Unknown values are silently dropped, which is a separate defect. | `booking-service/src/services/customer-plan-payments.service.ts:573` |
| All-days-required logic? | No. One common day is enough. | `capacity-commitment.ts:461` (`some`) |
| Wrong default weekdays, or timezone? | No. The comparison uses weekday names only. | same |
| V2 disabled, legacy invoked? | Yes. Only the legacy hold can emit this reason, and legacy is the default. | `booking-service/serverless.yml:47`, `vendor-service/src/services/sold-capacity.service.ts:703` |
| Stale commitment or missing inventory? | Not a factor. The legacy path does not use dated inventory. | `sold-capacity.service.ts` |

The path is: package published with weekday windows, sales control opened with a weekend commitment, package discovered, plan created, payment started, `holdPlanCapacity` called, commitment rejected. Four earlier steps could have caught the mismatch and none does. The best place is the sales-control gate, because the commitment's days and hours already reach Service Catalog in the lookup response and are discarded there (`service-catalog-service/src/integrations/vendor-capacity-commitments.ts`, `parseServiceWindow`).

`preferred_days_unavailable` does not exist anywhere in this repository.

The specific DEV package and commitment behind the reported failure were not inspected.

## 3. Capacity V2 status

| Capability | Status | Notes |
|---|---|---|
| Crew-minute commitment terms, immutable revisions, crew overlap protection | Full | `vendor-service/src/domain/crew-capacity.ts` |
| Deterministic dated buckets, rolling six-month generation, reconciliation | Full, shadow-only by default | `CAPACITY_INVENTORY_MODE` defaults to `shadow`; V2 authority comes from activation scopes |
| Whole-schedule atomic hold, confirm, release, expiry | Full, disabled by default | `CAPACITY_RESERVATION_MODE` defaults to `disabled` |
| Activation registry that stops legacy and V2 selling the same crew | Full, no stage allowed by default | `CAPACITY_ACTIVATION_ALLOWED_STAGES` empty |
| V2 checkout, recovery and late-payment handling in Booking | Full, disabled by default | `plan-checkout-v2.service.ts` |
| Inventory-based package availability | Full, off by default | `PACKAGE_AVAILABILITY_MODE` defaults to `off` |
| Dated allocation preview | Partial | `prepare` builds the schedule, but needs a plan id and is internal |
| Renewal capacity: confirm next cycle, release cycles | Partial | Internal Lambdas exist with no caller |
| Renewal charging, reminders, grace period, scheduler | Missing | No worker in any `serverless.yml` |
| Extending a subscription past its first six cycles | Missing | No operation adds cycles to a confirmed reservation |
| Yearly and one-time packages on V2 | Unsupported | Rejected in `domain/recurrence.ts` |

## 4. Current workflow

1. **Package creation and publication.** `POST /admin/packages`, then `/publish`. Every save writes an immutable revision. Editing a published package opens a draft while the published revision keeps selling.
2. **Sales control.** `PUT /admin/packages/{packageId}/sales-controls/{communityId}`. Needs at least one vendor and one commitment id, even when disabled.
3. **Proposal and commitment.** Vendor Service owns the terms. Accepting a proposal publishes `VendorCommitmentActivated`.
4. **Capacity generation.** Availability consumes the event and builds dated crew-minute buckets. Workers run every 1 to 30 minutes and hourly.
5. **Discovery.** `GET /packages` lists every published package with an open sales control. With availability mode off, nothing reflects capacity.
6. **Plan creation.** `POST /customer-plans` stores a pending plan. It checks no day or capacity.
7. **Payment.** Legacy claims a period quantity on the commitment. V2 prepares a dated schedule, holds all of it, then creates the payment order.
8. **Visits.** Legacy creates six months of deliverable visits after one payment. V2 marks cycle 1 paid and later cycles reserved for renewal.
9. **Assignment and completion.** Both engines share the crew assignment and visit completion services. V2 blocks unpaid visits.
10. **Renewal.** Nothing starts it.

## 5. Findings

Paths are relative to `apps/`.

| Id | Class | Severity | Service and endpoint | Source | Existing behaviour | Expected behaviour | Root cause | Resolution | Migration | Tests |
|---|---|---|---|---|---|---|---|---|---|---|
| F01 | VERIFIED_IN_SOURCE | High | Catalog, `PUT …/sales-controls/{communityId}` | `service-catalog-service/src/services/platform-packages.service.ts:509` | Sales open even when package days or hours never meet the commitment's | Incompatible supply is refused with a specific code | Commitment days are discarded by the parser | Compare each visit window with each linked commitment | None; existing open controls are reported, not closed | EG-R01, R02, R03 |
| F02 | VERIFIED_IN_SOURCE | High | Catalog, same endpoint | `service-catalog-service/src/schemas/platform-packages.schema.ts:130` | Vendor and commitment ids are mandatory | A control can be saved while awaiting supply, and is not sellable | `.min(1)` on both arrays | Allow empty lists; derive operational readiness separately | Additive | EG-S01, S03 |
| F03 | VERIFIED_IN_SOURCE | Critical | Booking, `POST /customer-plans` and payments | `booking-service/src/integrations/catalog.client.ts:223`, `domain/money.ts:18` | Package price is read unconverted, treated as rupees, then multiplied by 100 | One documented unit from Catalog to the provider | Catalog documents paise, Booking documents rupees | Decision D1; then an explicit conversion switch | Needs an audit of stored prices | EG-Q11, M01, M04 |
| F04 | VERIFIED_IN_SOURCE | High | Booking, `POST /customer-plans` | `booking-service/src/domain/create-booking.ts:352` | Uncommitted edit disables the amount comparison, so a stale price is accepted | 409 `PRICE_MISMATCH` | Check commented out | Decision D2 | None | 3 existing tests fail today |
| F05 | VERIFIED_IN_SOURCE | High | Booking, `POST /customer-plans/{planId}/payments` | `booking-service/src/services/customer-plan-payments.service.ts:573` | Unknown weekday values are dropped; if none remain, the day check is skipped | Invalid values are rejected | `filter(Boolean)` | Reject with a clear error | Rows with bad values fail before payment | EG-R04, R05 |
| F06 | VERIFIED_IN_SOURCE | High | Booking, legacy activation | `booking-service/src/domain/package-visit.ts:155` | Visits fill the first available dates, so four weekend washes land on two weekends, and a six-month plan finishes early | Visits are spread through each cycle | Sequential fill without cycle awareness | Move sales to V2, which already does this. Legacy correction is decision D3 | Existing visits unchanged | EG-R06, R14, B03 |
| F07 | VERIFIED_IN_SOURCE | High | Booking, legacy activation | same | All six months become deliverable after one payment | Only the paid cycle is executable | No billing cycle on legacy visits | V2 already separates them; decision D3 for legacy | Existing visits unchanged | EG-N02, B14 |
| F08 | VERIFIED_IN_SOURCE | Medium | Booking | `booking-service/src/domain/visit-recurrence.ts:30`, `domain/customer-plan.ts:205` | 31 January plus one month becomes 3 March | Clamp to the last day of the month, as V2 does | Unclamped date arithmetic | Clamp in both helpers | New plans only | EG-R08, R09 |
| F09 | MISSING | High | Booking and Availability | none | No customer schedule quote | Customer sees dated visits before paying | Preview exists only inside `prepare` | Reuse the V2 planner in a read-only quote | Additive | EG-Q01 to Q12 |
| F10 | MISSING | High | Booking | `booking-service/src/services/plan-checkout-v2.service.ts:807` | Renewal capacity operations have no caller | Due plans are found, charged, confirmed or released | Never built | Decisions D5 and D6 first | Additive | EG-N03 to N08 |
| F11 | MISSING | High | Availability | `availability-service/src/capacity-inventory/services/renewal-capacity.service.ts` | A plan never gets reservations beyond its first six cycles | Horizon rolls after each renewal | No extension operation | New operation on the existing reservation | Additive | EG-N09 |
| F12 | IMPLEMENTED_BUT_DISABLED | High | Catalog, `GET /packages` | `service-catalog-service/serverless.yml:43` | Availability is not shown | Sold-out or incompatible packages are visible as such | Mode `off` | Enable `shadow`, compare, then `authoritative` | Configuration | EG-Q01 to Q04 |
| F13 | MISSING | Medium | Catalog, sales controls | `service-catalog-service/src/repositories/platform-packages.repository.ts` | Each save overwrites the previous state | Every change is kept with actor and time | No history row | Write an audit row in the same transaction | Starts from first new save | EG-S05, S07 |
| F14 | MISSING | Medium | Catalog, package lifecycle | `platform-packages.schema.ts` | No optional start or end date, and no renewal flag | Seasonal packages supported | Never modelled | Add optional fields | Absent means evergreen | EG-P01 to P08 |
| F15 | CONTRACT_DRIFT | Medium | Catalog, Availability | `platform-packages.service.ts:668` | Seven-day future start is hardcoded in Catalog and configured in Availability | One setting | Duplicated constant | Read from environment | None | Config test |
| F16 | VERIFIED_IN_SOURCE | Medium | Catalog | `platform-packages.repository.ts:96` and `:186` | `console.log` prints full sales-control rows on customer requests | Structured logging only | Debug code left in | Remove | None | None |
| F17 | MISSING | Medium | Booking | `booking-service/src/schemas/customer-plans.schema.ts` | Customer cannot choose a day or a start date | Chosen day is honoured exactly | Not modelled | Add optional fields through quote and plan | Additive | EG-R02, R12 |
| F18 | PARTIALLY_IMPLEMENTED | Medium | Availability | `availability-service/src/capacity-inventory/domain/allocation-planner.ts` | Visits are spread evenly, but two may share a week when dates are full | Optional weekly maximum | No spacing policy | Decision D4 | Additive | EG-R07, R14 |
| F19 | CONTRACT_DRIFT | Low | All | service OpenAPI files | Platform package schemas and price units are incomplete or contradictory | Documents match handlers | Not regenerated | Update with each phase | None | Contract tests |
| F20 | VERIFIED_IN_SOURCE | Medium | Booking, `POST /customer-plans` | `booking-service/src/domain/create-booking.ts` (`assertVendorEligible`) | Uncommitted edit skips the vendor onboarding check | Only approved vendors receive plans | Check commented out | Decision D2 | None | Existing test |

## 6. Service boundaries

Current ownership matches the target. Service Catalog owns commercial rules. Vendor Service owns commitments. Availability owns dated capacity and reservations. Booking owns plans, payments and visits. No service reads another service's table. No new service is needed.

Booking's CloudFormation stack was reported at 490 of 500 resources in the Phase 8.4 handover. New Booking endpoints must share existing functions, or the stack must be split first.

## 7. Baseline before any change

| Service | Tests passed | Failed | Type errors | Lint errors |
|---|---|---|---|---|
| Availability | 408 | 0 | 3 | 13 |
| Service Catalog | 194 | 0 | 6 | 38 |
| Booking | 423 | 3 | 22 | 124 |
| Vendor | 483 | 120 | 27 | 69 |
| Partner BFF | 74 | 0 | not run | not run |
| Event platform library | 179 | 2 | not run | not run |

- The 3 Booking failures are caused by F04. A further 39 Booking tests did not run.
- The Vendor failures are mostly authorization expectations across 20 suites.
- One Event platform suite also fails to start.
- Tests ran against the in-memory store. DynamoDB Local is not installed, so transaction and concurrency behaviour against a real engine is NOT_VERIFIED.

## 8. Decisions needed

| Id | Decision | Recommendation | Until decided |
|---|---|---|---|
| D1 | Are package prices stored in DEV as paise (64900 for ₹649) or rupees (649)? | Paise everywhere, as Catalog documents | Behaviour unchanged |
| D2 | Were the price check and vendor onboarding check disabled on purpose? | Restore both before any real payment | Left as found |
| D3 | Correct legacy visit spreading, or move sales to V2? | Move sales to V2 and leave existing legacy visits alone | Legacy unchanged |
| D4 | Is Weekend Full Wash exactly four visits per month, even with five weekends? | Yes. Offer "every weekend" as a separate package type later | Four, as V2 does today |
| D5 | Does a billing cycle start on the confirmed service start date, or when the first job starts? | Confirmed service start date for V2 plans | Plan field still set at first job |
| D6 | Renewal rules: charge timing, grace period, and price used | Charge 3 days before the cycle, allow 3 days' grace, then release; keep the purchased price unless notice is given | No renewal charging is built |
| D7 | When sales close, what happens to checkouts in progress and to renewals? | Honour holds already taken, refuse new ones, and let existing customers renew | V2 holds already taken complete |
| D8 | How far ahead may a customer choose a start date? | Keep 7 days | 7 days |
