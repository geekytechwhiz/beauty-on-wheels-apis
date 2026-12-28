# Final report: evergreen packages, recurring scheduling and Capacity V2

25 December 2026, branch `code-gen`. All work is in the working tree. **Nothing was committed, pushed or deployed, and no DEV data was created or changed.** The mobile repository was not touched.

## 1. Executive summary

The reported failure, `preferred_days_not_covered` at payment, is now caught when an admin opens sales. Customers see only days a vendor serves, and can get dated visits before paying. Packages and sales controls work with no end date, and sales can be opened before a vendor exists without anything becoming purchasable.

Renewals are now built to your rules: payable 3 days before each new cycle, 3 days' grace, at the original price. The customer pays each renewal; nothing is debited automatically. V2 stays switched off until you deploy and activate it.

| Area | Classification |
|---|---|
| Evergreen packages and sales controls | READY for DEV deployment |
| Preferred day, start date and schedule quote | READY_WITH_LIMITATIONS: V2 communities only |
| Capacity inventory and atomic reservation | READY for DEV; AWS behaviour NOT_VERIFIED |
| Purchase, payment and paid visits on V2 | READY for DEV with sandbox payments |
| Turning off auto-renewal | READY for DEV, V2 plans only |
| Renewal payment, grace period, release, extending past six months | READY_WITH_LIMITATIONS: paid by the customer, no automatic debit or reminder |
| Moving communities that have paid plans on the old engine | BLOCKED: Booking export not built |
| Current DEV data and deployed settings | NOT_VERIFIED: AWS needs MFA |
| Production | BLOCKED: see sections 16 and 21 |

## 2. Verified existing implementation

Crew-minute commitments, six-month inventory, reservations, payment recovery and engine activation were already built and are switched off by default. Detail is in the [assessment](phase-0-architecture-assessment.md).

## 3. Root causes

- Nothing compared package days with commitment days until payment. Service Catalog received the commitment's days and discarded them.
- Unknown day names were silently dropped, which could skip the day check.
- Month-end dates spilled into the next month: 31 January plus one month became 3 March.

## 4. Changes by service

- **Service Catalog:** optional package dates and renewal flag; sales controls without a vendor; day and hour check when opening sales; readiness status; permanent sales history; only served days shown to customers. Debug printing of customer rows removed.
- **Availability:** read-only schedule quote; plans limited to the chosen day; adds renewal cycles inside the six-month horizon; frees block-boundary markers when a renewal is released.
- **Booking:** quote endpoint; single-use quotes; day and start choice; checkout stops before payment if quoted dates are gone; other available days suggested; auto-renewal off; month-end fix; unknown days refused; renewal payment, grace period, release and further cycles.
- **Vendor, Partner BFF:** no changes.

## 5. V2 components reused

The allocation planner, dated buckets, reservations, activation registry, checkout recovery and renewal release. No second scheduling engine was added.

## 6. New components

`domain/sales-supply.ts` in Catalog, the `quoteCapacityAllocation` and `extendRenewalCycles` Lambdas in Availability, and the plan quote and renewal records in Booking (`plan-renewals.service.ts`).

## 7. Files modified

Main files: Catalog `platform-packages.service.ts`, `platform-packages.repository.ts`, `sales-supply.ts`, `vendor-capacity-commitments.ts`; Availability `allocation-planning.service.ts`; Booking `customer-plans.service.ts`, `plan-checkout-v2.service.ts`, `customer-plans.repository.ts`, `customer-plan.ts`, `visit-recurrence.ts`; three `serverless.yml` files; the shared capacity contract. The tree also holds your earlier Phase 8.4 work, so review the diff file by file before committing.

## 8–10. API, data and event changes

Two new customer endpoints, optional fields on existing ones, renewal payment on the existing payment endpoint, four new record types, no new index and no event change. See [target architecture and contracts](target-architecture-and-contracts.md).

## 11. Migration and compatibility

No migration needed. All API changes are additive. See [migration, testing and DEV journey](migration-testing-and-dev-journey.md).

## 12–13. Test results

Availability passes 419 of 419, Catalog 238 of 238 and Booking 520 with 3 known failures. No suite has a new failure. 3 Booking, 120 Vendor and 2 event platform tests failed before this work and still fail. Transaction and race tests ran on DynamoDB Local.

## 14. Security review

- Customer identity comes from the token. Another customer's quote returns 404, and another customer's plan returns 403.
- Clients cannot set price, vendor or duration. Quotes expose no vendor or crew ids.
- The internal quote Lambda has no HTTP route, and Booking's role is granted that function by name.
- The customer endpoints check who owns the vehicle, plan or quote. They do not check the CUSTOMER role, which matches the existing Booking endpoints.
- Sandbox payments are refused in production by code.
- **Open risk:** the price check and the vendor onboarding check in `create-booking.ts` are off, as you confirmed. A customer app showing an old price is charged the current one without warning, and a vendor who has not finished onboarding can receive plans. Purchases made with a quote are protected from price changes.

## 15. Observability

Existing metrics cover generation, holds, payments and renewals. Renewals add counts for due, lapsed, blocked extension and needs attention. No alarm is attached to them yet. Quote refusals are not yet measured separately; only checkout refusals are. The runbook notes that capacity alarms have no recipient until one is attached.

## 16. Deployment readiness

Ready for a DEV deployment decision, in the order Availability, Catalog, Booking. Booking uses 488 of 500 CloudFormation resources, so the next Booking feature needs the stack split first. Vendor packaging was not verified.

## 17. Manual validation

The 30-step journey and negative scenarios are in the [DEV journey](migration-testing-and-dev-journey.md#4-manual-dev-journey). Postman requests S06 and N9 (now with renewals) are new and have not been run against DEV.

## 18–20. Client requirements

- **Admin Portal:** allow opening sales without a vendor, and show readiness and the mismatch error.
- **Customer App:** add quote, day choice, auto-renewal off and a **renew button** that uses `renewal` on the plan. Without that button no V2 plan can be renewed, and its later visits are released after the grace period. Existing purchases keep working.
- **Partner App:** nothing required.

## 21. Remaining risks

1. Packages saved as `64900` instead of `649` would charge 100 times too much. Check DEV before taking payment.
2. Renewals:
   - No message tells the customer a renewal is due.
   - Visits dated in the 3-day grace period cannot be carried out until the renewal is paid. After a late payment, a manager must move the ones whose date has passed.
   - A plan can hold at most 999 visits, about 20 years at four a month.
   - V2 plans paid before this version get their renewal record only when the customer pays, so an unpaid one is not released automatically. None should exist, because V2 is off by default; DEV was not checked.
3. A quote does not hold capacity, so dates can go before payment. The customer is then asked for a new quote.
4. Expired quote rows are not deleted until expiry is enabled on the Booking table.
5. Communities on the old engine have no quotes, and still create six months of visits after one payment.
6. Behaviour under real AWS load is unknown.

## 22. Decisions made on 25 December 2026

| Id | Decision |
|---|---|
| D1 | Package prices are whole rupees |
| D2 | The two disabled checks in `create-booking.ts` stay off |
| D3 | New sales move to V2 when you activate a community; old visits are left alone |
| D4 | Exactly four visits a month |
| D5 | A cycle starts on the confirmed service start date |
| D6 | Renewals open 3 days before the cycle, with 3 days' grace, at the original price |
| D7 | Closing sales lets held checkouts finish, refuses new purchases and allows renewals |
| D8 | A customer may start up to 7 days ahead |

**Postponed by the owner:** renewal reminders, and automatic debit, which needs a payment mandate setup. The renew button in the customer app is being added now, as separate work.
