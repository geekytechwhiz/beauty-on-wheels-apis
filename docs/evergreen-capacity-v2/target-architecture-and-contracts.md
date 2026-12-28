# Evergreen packages and Capacity V2: target architecture and contracts

State: implemented locally. Not committed, not pushed, not deployed. Items marked PROPOSED are not built.

## 1. Service responsibilities

| Service | Owns | Does not own |
|---|---|---|
| Service Catalog | Packages, prices, visit windows, sales controls, history | Dated capacity |
| Vendor | Agreements, crews, proposals, commitments (crew-minute terms) | Package prices |
| Availability | Dated buckets, planning, quotes of dates, holds, reservations, engine choice per community | Payments, plans |
| Booking | Purchase quotes, plans, payments, visits, renewals | Buckets |
| Partner BFF | Read aggregation for managers and crews | Any record |

No service reads another service's table. Calls between them are IAM Lambda invokes or events.

## 2. Lifecycles

- **Package:** draft, published, paused, archived. End date is optional; none means evergreen. Published revisions are immutable, and a plan keeps the revision and price it bought.
- **Sales control:** enabled or disabled, with no end date. Commercial state and operational readiness are separate. Readiness is derived on read: `compatible`, `packageNotPublished`, `noVendorCommitment`, `commitmentEnded`, `incompatibleServiceDays`, `incompatibleServiceWindow`, `notEvaluated`.
- **Vendor commitment:** proposal sent, accepted, active, revised, ended or cancelled. Unchanged by this work.
- **Rolling inventory:** `CAPACITY_HORIZON_MONTHS` (6) months of buckets beyond the latest allowed start. Scheduled workers add missing dates only. Unchanged by this work.
- **Reservation:** prepared, held, confirmed, then released or expired. Later cycles of an auto-renewing plan are `renewalReserved` until paid.

## 3. Purchase sequence

```mermaid
sequenceDiagram
  participant C as Customer app
  participant B as Booking
  participant S as Service Catalog
  participant A as Availability
  participant P as Payment provider
  C->>B: POST /customer-plans/quotes
  B->>S: package, price, sales state
  B->>A: quoteCapacityAllocation (read only)
  A-->>B: dated visits
  B-->>C: quoteId, dates, total, expiresAt
  C->>B: POST /customer-plans (quoteId)
  B->>B: create plan and mark quote used (one transaction)
  C->>B: POST /customer-plans/{planId}/payments
  B->>A: prepare, compare with quoted dates, hold
  B->>P: create order
  P-->>B: payment captured
  B->>A: confirm reservation
  B->>B: write visits, cycle 1 paid, later cycles reserved
```

If the quoted dates are gone, checkout stops at the comparison with `QUOTE_SCHEDULE_CHANGED`. Nothing is held and no payment order is created.

## 4. Payment and renewal

- Payment recovery (late payments, unknown outcomes, duplicate callbacks) was already built and is reused unchanged.
- A customer can turn auto-renewal off. Paid visits stay. Every later cycle is cancelled and its capacity returned.
- Each auto-renewing V2 plan has one renewal record for its next cycle. It opens 3 days before the cycle and closes 3 days after the cycle starts, at midnight in the plan's timezone. The price is the one on the plan's purchase snapshot.
- The customer pays with the same `POST /customer-plans/{planId}/payments`. There is no automatic debit, because the payment integration has no stored mandate.
- A paid renewal confirms the reserved cycle, makes its visits deliverable and creates the next renewal record in one step that can be repeated safely.
- An unpaid renewal is closed only after asking the payment provider about every order opened for it. Then every later cycle is cancelled, its capacity returned, and auto-renewal turned off.
- Two payments for one cycle, or a payment after closing, go to the existing payment review list.
- When a renewed cycle starts, Availability adds further cycles up to the six-month horizon (`extendRenewalCycles`) and Booking writes their visits. If no capacity is free, it tries again every day.
- **Sales closure:** closing sales refuses new purchases. Checkouts that already hold capacity finish, and renewals do not read sales settings.
- The existing one-minute checkout recovery job runs all of this, so there is no new schedule.

## 5. Data model

| Service | Record | PK / SK | Status | Access pattern |
|---|---|---|---|---|
| Catalog | Sales control | existing | Extended: `supply`, `closedAt`, `closedBy`; `vendorId` optional | Get by package and community. The customer index keys exist only when sellable |
| Catalog | Sales control revision | package PK / `SALES_HISTORY#{communityId}#{version}` | New, immutable | Query newest 50 for one community |
| Catalog | Package | existing | Extended: `effectiveFrom`, `effectiveUntil`, `autoRenewSupported` | Unchanged |
| Booking | Plan quote | `PLAN_QUOTE#{quoteId}` | New, short-lived | GetItem only |
| Booking | Customer plan | `CUSTOMER_PLAN#{planId}` | Extended: `preferredServiceDay`, `requestedStartDate`, `quoteId`, `quotedSchedule`, `billingCycles` | Unchanged |
| Booking | Renewal | `CUSTOMER_PLAN#{planId}` / `RENEWAL#{cycle}` | New, one per cycle | GetItem; due work by Query on `GSI2` `RENEWAL_DUE`, sparse |
| Booking | Horizon work | `CUSTOMER_PLAN#{planId}` / `RENEWAL_HORIZON` | New, removed when done | Same `GSI2` query |
| Booking | Payment | existing | Extended: `billingCycle` on renewal payments | Unchanged |
| Availability | Reservation | existing | Extended: `renewalExtensions`, one manifest per added cycle | GetItem |

- No new index and no Scan. Quote ids are random, so writes spread evenly.
- **Concurrency:** sales control saves check the version and write the history row in one transaction. Plan creation marks the quote used in the same transaction, so two purchases cannot share a quote.
- **Capacity invariants:** held, sold and renewal-reserved minutes never exceed sellable minutes and always match active reservations. Shared crew minutes are counted once across packages.
- **Retention:** a quote stops working at `validUntil`. `expiresAt` is a cleanup time only. The Booking table has no expiry setting in this repository, so quote rows stay until one is added. Three existing record types also carry `expiresAt`, so check them before enabling it.
- **Cost:** a quote costs one planning read and one small write.

## 6. API changes

All changes are additive. Prices are whole rupees: ₹649 is `649`, including in the older field name `totalMinor`. Vendor payouts and vendor offerings remain in paise. The brief asked for paise throughout; the owner confirmed whole rupees for package prices on 25 December 2026.

| Method and path | Who | Change |
|---|---|---|
| `POST /customer-plans/quotes` | Customer | New |
| `POST /customer-plans/{planId}/auto-renew/disable` | Customer who owns the plan | New |
| `POST /customer-plans/{planId}/payments` | Customer who owns the plan | Also pays the next cycle of a paid auto-renewing plan |
| `GET /customer-plans/{planId}` | Customer who owns the plan | Optional `renewal`: cycle dates, `opensAt`, `payBy`, price, `payable` |
| `POST /customer-plans` | Customer | Optional `preferredServiceDay`, `requestedStartDate`, `quoteId` |
| `POST /admin/packages`, `PATCH /admin/packages/{packageId}` | Admin | Optional `effectiveFrom`, `effectiveUntil`, `autoRenewSupported` |
| `GET /admin/packages/{packageId}` | Admin | Adds `operationalReadiness`; `?salesHistoryCommunityId=` adds history |
| `PUT /admin/packages/{packageId}/sales-controls/{communityId}` | Admin | Vendor and commitment lists may be empty; incompatible supply is refused |
| `GET /packages`, `GET /packages/{packageId}` | Customer | Windows show only days a vendor serves; adds `recurrence`, `priceUnit` |
| `quoteCapacityAllocation` | Booking only, IAM invoke | New internal Lambda in Availability |

Quote request:

```json
{
  "offeringId": "pkg_weekend",
  "vehicleId": "veh_1",
  "location": { "fulfilmentType": "community", "communityId": "comm_1" },
  "visitWindowId": "weekend",
  "preferredServiceDay": "SAT",
  "requestedStartDate": "2027-01-02",
  "autoRenew": true
}
```

Quote response data, shortened:

```json
{
  "quoteId": "QT-…",
  "totalMinor": 649,
  "currency": "INR",
  "billingCycle": { "startDate": "2027-01-02", "endDateExclusive": "2027-02-02" },
  "schedule": [{ "sequence": 1, "serviceDate": "2027-01-02", "durationMinutes": 30 }],
  "reservationRequired": true,
  "expiresAt": "2027-01-01T04:10:00.000Z"
}
```

A quote holds no capacity. Each call creates a new quote.

## 7. Errors

| Code | HTTP | Meaning | App should |
|---|---|---|---|
| `SALES_PREREQUISITE_FAILED` with `INCOMPATIBLE_SERVICE_DAYS` or `INCOMPATIBLE_SERVICE_WINDOW` | 409 | Commitment cannot serve any package window | Show both sets of days or hours to the admin |
| `SERVICE_DAY_NOT_OFFERED` | 409 | Day is not in the window | Offer the listed days |
| `START_DATE_NOT_PERMITTED` | 409 | Outside today to 7 days ahead | Change the date |
| `RENEWAL_NOT_DUE` | 409 | The next cycle is not open for payment yet | Show `opensAt` |
| `RENEWAL_EXPIRED` | 409 | Grace period is over | Offer a new plan |
| `RENEWAL_PAYMENT_IN_PROGRESS` | 409 | Turning renewal off while a paid renewal is finishing | Retry shortly |
| `AUTO_RENEW_NOT_SUPPORTED` | 409 | Package does not renew | Turn renewal off |
| `CAPACITY_UNAVAILABLE`, `CAPACITY_HORIZON_INSUFFICIENT` | 409 | No complete schedule | Offer days listed as `ALTERNATIVE_SERVICE_DAY` in `error.details` |
| `CAPACITY_SALES_CLOSED` | 409, retryable | Community paused or migrating | Try later |
| `QUOTE_NOT_SUPPORTED` | 409 | Community still on the old engine | Continue without a quote |
| `QUOTE_NOT_FOUND` | 404 | Unknown, or another customer's quote | Request a new quote |
| `QUOTE_EXPIRED`, `QUOTE_ALREADY_USED`, `QUOTE_VERSION_CONFLICT`, `QUOTE_SCHEDULE_CHANGED` | 409 | Quote can no longer be used | Request a new quote |
| `QUOTE_MISMATCH` | 409 | Purchase differs from the quote | Fix the request or quote again |
| `PLAN_NOT_PAID`, `AUTO_RENEW_CHANGE_NOT_SUPPORTED` | 409 | Unpaid plan, or a plan on the old engine | Explain; no retry |
| `PLAN_VERSION_CONFLICT` | 409, retryable | Plan changed at the same time | Retry |

## 8. Access control

| Operation | Customer | Registrant | Vendor or staff | Admin |
|---|---|---|---|---|
| Quote, create plan | Own vehicle only | Own vehicle only* | Own vehicle only* | Own vehicle only* |
| Turn off auto-renewal | Own plan only | Own plan only* | Own plan only* | Own plan only* |
| Packages and sales controls (write) | No | No | No | Yes |
| Package prices | Read | No | No change allowed | Yes |
| Internal quote | Never over HTTP; Booking's IAM role only | | | |

\* Booking checks ownership, not role, on these endpoints. The existing plan endpoints work the same way.

Quotes never return vendor, crew, commitment or pool ids.

## 9. Client work

| App | Needed | Optional |
|---|---|---|
| Admin Portal | Allow saving a sales control without vendor or commitment. Show `operationalReadiness` and the incompatibility error | Start and end date, renewal switch, sales history |
| Customer App | Send whole-rupee totals back unchanged | Day and start choice, dated quote before payment, turn off auto-renewal, pay a renewal |
| Partner App | None | None |

Older app versions keep working because every new request field is optional. Discovery may show fewer days than before, because days no vendor serves are now hidden.

## 10. Events

No event was added or changed. `quoteCapacityAllocation` is a synchronous internal contract in `libs/event-platform/src/core/contracts/capacity-reservation.contract.ts`.
