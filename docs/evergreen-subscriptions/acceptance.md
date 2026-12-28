# Acceptance test traceability

Run on 27 December 2026 on DynamoDB Local; every PASS below was executed. `RG`, `PL`, `MG` and `SC` are test names in Booking:

- `RG`: `src/services/visit-generation.flow.spec.ts`
- `PL`, `MG`: `src/services/plan-lifecycle.flow.spec.ts`
- `SC`: `src/services/evergreen-scenario.flow.spec.ts`, which runs the real Booking and Availability code together. Catalog's answer and Razorpay are stand-ins.

The other names are the spec files of the service mentioned.
Totals: 93 PASS, 1 BLOCKED, 3 NOT_EXECUTED. The expected result of each test is its criterion.


## A. Evergreen subscription

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| A1 | Package without end date | Catalog evergreen-packages.flow EG-P01, P02, P03 | Sold after six months | PASS |
| A2 | Sales control without end date | Catalog evergreen-packages.flow EG-S01, S03, S04 | Stays open until closed | PASS |
| A3 | Active beyond six months when renewed | Booking visit-generation.flow RG-50 | 13 renewals to March 2028, no gap and no repeat | PASS |
| A4 | Disabling sales prevents new purchases | Booking plan-renewals.flow EG-S08; Catalog EG-S05 | Purchase refused | PASS |
| A5 | Existing subscriptions continue | Booking plan-renewals.flow EG-N08 | Renewal accepted while sales are closed | PASS |
| A6 | Finite and one-time unchanged | Catalog EG-P04; Availability renewal-extension.flow EG-N10; existing suites | Same results as before | PASS |

## B. Recurrence

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| B1 | Tuesday and Friday | Availability service-recurrence.spec; SC-01 | 9 dates in January 2027 | PASS |
| B2 | Several weekdays | Catalog package-recurrence.spec; Booking customer-plans.quote.spec | Rule and customer choice both work | PASS |
| B3 | Services independent | Availability service-recurrence.spec; SC-33 | Own dates and counts per service | PASS |
| B4 | Billing independent of washes | Catalog package-recurrence.spec | Weekly rule on monthly billing, price fixed | PASS |
| B5 | Partial first week | Availability service-recurrence.spec | Only the days left count | PASS |
| B6 | 8, 9 or 10 occurrences by policy | Availability service-recurrence.spec; SC-33 | Rule: 9, 8, 9, 9, 8, 9. Fixed: 4 each month | PASS |
| B7 | More fixed washes than service days | Availability service-recurrence.spec; Catalog package-recurrence.spec | Refused before payment, never two on one day | PASS |
| B8 | Month end and year end | Availability recurrence.spec P3-T03, service-recurrence.spec | Month ends clamp, no repeat over New Year | PASS |
| B9 | Leap years | Availability service-recurrence.spec, horizon.spec; RG-50 | 29 February 2028 included | PASS |
| B10 | Timezone | Booking RG-10; Availability time.spec | New day starts at midnight in India | PASS |
| B11 | Invalid rules rejected | Catalog package-recurrence.spec, evergreen-packages.flow EG-R03 | 400 | PASS |
| B12 | Effective dates | Catalog sales-supply.spec EG-P04; Booking PL-20 | Inclusive dates; new days from the next cycle | PASS |

## C. Rolling generation

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| C1 | Only 30 days at activation | Booking RG-01 | 9 visits written, 52 washes reserved | PASS |
| C2 | Six months reserved independently | RG-01, SC-01 | 6 cycles | PASS |
| C3 | Daily run creates only what is missing | RG-10 | One new visit | PASS |
| C4 | Duplicate messages | RG-12, load spec | No second visit | PASS |
| C5 | Concurrent workers | RG-12 (12 at once), RG-14 | Each visit once | PASS |
| C6 | Failed write keeps the cursor | RG-13 | Next run finishes it | PASS |
| C7 | Missed jobs recover | RG-11 | One run catches up on weeks | PASS |
| C8 | Rescheduled not recreated | RG-20 | Old day stays empty | PASS |
| C9 | Cancelled not recreated | RG-21 | Not recreated | PASS |
| C10 | Existing future visits adopted | MG-02 | All kept, none doubled | PASS |
| C11 | History unchanged | MG-02, SC-25 | January identical after renewals | PASS |

## D. Capacity reservation

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| D1 | Every wash has a reservation | SC-01 to SC-25 with reservation audit | No difference between services | PASS |
| D2 | A visit does not consume capacity again | SC pool audit | No drift | PASS |
| D3 | Insufficient capacity prevents a sale | SC-30, Availability capacity-reservation.flow | Refused, no payment order | PASS |
| D4 | Concurrent purchases never oversell | SC-30: 34 buyers, 28 places | 28 sold in total, never more | PASS |
| D5 | Abandoned holds released | Booking plan-checkout-v2.flow; Availability P3-T33 | Released after expiry | PASS |
| D6 | Renewal reservations reduce sellable minutes | SC-30, SC-31 | Later months are full too | PASS |
| D7 | Renewal confirm makes no duplicate | Booking EG-N03, RG-30; SC-20 | Same visit ids | PASS |
| D8 | Horizon extends | SC-19, Availability EG-N09, P2-T44 | Seventh cycle reserved | PASS |
| D9 | Partial failures compensated | Availability P3-T33, P4-T52; Booking PL-04 | Finished or given back later | PASS |
| D10 | Extension failure gives an exception | RG-34 | Dates reported, retried daily, nothing lost | PASS |

## E. Crew allocation

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| E1 | New customer assigned automatically | SC-13 to SC-15 | Eleventh customer on the same crew | PASS |
| E2 | Crew preference kept | Availability service-recurrence.spec | Known crew first, another only when it is full | PASS |
| E3 | Capacity shared across packages | Availability workforce-capacity.flow | Minutes counted once | PASS |
| E4 | One vendor, several communities | SC (lake and hill) | Each by its own crew | PASS |
| E5 | Same crew, overlapping windows | Vendor team-overlap.spec 3, 4 | Refused | PASS |
| E6 | Different crews may overlap | Vendor team-overlap.spec 7; SC | Allowed | PASS |
| E7 | Shared staff not double-booked | Vendor team-overlap.spec 8, 8b | Refused, person named | PASS |
| E8 | Travel buffers | Vendor team-overlap.spec 5 | Refused when too short | PASS |
| E9 | Inactive staff excluded | Availability workforce-capacity.flow; Booking staff-visit-security.spec | Minutes removed, access denied | PASS |
| E10 | Inactive crews excluded | Vendor capacity-proposals.crew-minutes.spec; Booking staff-visit-security.spec | Refused | PASS |
| E11 | Insufficient capacity is controlled | Availability workforce-capacity.flow; RG-34 | Shortage or exception | PASS |
| E12 | Reassignment stays consistent | Booking visit-transfer.flow, RG-22 | Allocation first, then visit | PASS |

## F. Payment and renewal

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| F1 | Paid visits executable | SC-17, SC-20 | 11 for the crew | PASS |
| F2 | Unpaid renewals blocked | SC-18; staff-visit-security.spec G-05 | Hidden and refused | PASS |
| F3 | Failed payment uses no entitlement | Booking plan-checkout-v2.flow, EG-N05 | Nothing consumed | PASS |
| F4 | Renewal updates existing visits | RG-30, SC-20 | Same visits become paid | PASS |
| F5 | Duplicate callbacks | Booking plan-checkout-v2.flow | Applied once | PASS |
| F6 | Paid-through date | RG-30, RG-32 | No unpaid work after it | PASS |
| F7 | Grace period | Booking EG-N05, "lead and grace days are settings" | 3 days, then released | PASS |
| F8 | Approved payment exceptions | Booking plan-checkout-v2.flow (late and duplicate capture) | Existing review rules | PASS |
| F9 | Cancellation consistent | PL-01, PL-02 | Recorded, no automatic refund | PASS |
| F10 | Refund workflow | None | No refund policy exists | BLOCKED |

## G. Cancellation

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| G1 | Auto-renewal off keeps paid visits | RG-32, SC-21, SC-22 | 9 paid washes kept | PASS |
| G2 | Unpaid reservations released | SC-23, EG-N06, N07 | Only the 9 paid remain | PASS |
| G3 | Immediate cancellation stops generation | PL-01, PL-05 | No open visit left | PASS |
| G4 | Completed visits unchanged | PL-01 | Unchanged | PASS |
| G5 | Not recreated | PL-05, SC-24 | None | PASS |
| G6 | With generation at the same time | PL-05 | Safe | PASS |
| G7 | With renewal at the same time | PL-07, PL-09 | One of two clean results | PASS |
| G8 | With extension at the same time | PL-10 | Nothing left reserved | PASS |
| G9 | Repeated requests | PL-03 | No change | PASS |

## H. Migration

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| H1 | Legacy plans readable | Existing Booking suite, MG-01 | Unchanged | PASS |
| H2 | Visit ids kept | MG-02 | Same ids | PASS |
| H3 | Reservations kept | MG-02, MG-04 | Unchanged | PASS |
| H4 | No duplicates | MG-02 | None | PASS |
| H5 | Unclear plans reported | MG-03 | needsReview, not touched | PASS |
| H6 | Dry run writes nothing | MG-01, MG-06 | No write | PASS |
| H7 | Rollback keeps history | MG-04 | All reserved visits written, none deleted | PASS |
| H8 | Cohorts isolated | RG-03 | Other communities keep the old behaviour | PASS |
| H9 | Run against DEV data | None | AWS needs the owner's MFA session and approval | NOT_EXECUTED |

## I. Security

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| I1 | Another customer's plan | customer-plans.quote.spec "changing a plan", customer-plans.service.spec, RG-51 | 403 | PASS |
| I2 | Another vendor's workload | SC-16, partner-manager-read.service.spec | 403 | PASS |
| I3 | Unassigned visits | staff-visit-security.spec | Refused | PASS |
| I4 | Payment-blocked visits | staff-visit-security.spec G-05 | Refused | PASS |
| I5 | Internal repair | visit-generation.spec; no HTTP route in the template | Only IAM can invoke | PASS |
| I6 | IAM policies on AWS | None | Not deployed | NOT_EXECUTED |
| I7 | Changed identifiers | staff-visit-security.spec, Availability P3-T24, P5-T30 | Refused | PASS |

## J. Resilience and performance

| ID | Criterion | Test | Actual result | Status |
|---|---|---|---|---|
| J1 | Duplicate events | RG-12, Availability P2-T33 | Ignored | PASS |
| J2 | Out-of-order events | Availability P2-T35, P2-T41 | Older version ignored | PASS |
| J3 | Partial batch failure | visit-generation.spec | Only the bad message returns | PASS |
| J4 | Stale leases | RG-13, RG-14 | Taken over; old worker cannot write | PASS |
| J5 | Repeated delivery after redrive | RG-12, load spec | Writes nothing | PASS |
| J6 | Queue, redrive and throttling on AWS | None | Not deployed | NOT_EXECUTED |
| J7 | Bounded volume | visit-generation.load.spec, 100,000 schedules | 266 reads for 10,000 due | PASS |
| J8 | No scans in routine jobs | visit-generation.load.spec | Index queries only | PASS |
| J9 | Pagination misses nothing | visit-generation.load.spec, MG-06 | Every due plan once | PASS |
| J10 | Transient failures retried | RG-15 | Growing pauses, exception after three | PASS |
| J11 | Reconciliation | RG-13, RG-23, PL-04 | Repaired or reported | PASS |

## The 25-step scenario

| Steps | What ran | Status |
|---|---|---|
| 1 to 6 | Package rule and evergreen sales are covered by Catalog's own tests. In the scenario Catalog's answer is a stand-in, and coverage approval in Vendor is represented by its commitment event | PASS in parts, not as one chain |
| 7 to 25 | One test: crew of two, commitment, inventory, ten simultaneous purchases, eleventh customer, outlook, staff list, February, auto-renewal off, renewal payment, seventh cycle, no later washes, history | PASS |
| Second community | Same vendor, same morning, other crew with other people | PASS |
| On deployed DEV | Needs deployment and owner-created data | NOT_EXECUTED |
