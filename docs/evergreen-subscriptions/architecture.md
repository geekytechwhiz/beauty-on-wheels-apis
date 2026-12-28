# Architecture

## 1. Assessment

What the code did before this change, on plans that use Capacity V2.

| Area | Before | Gap |
|---|---|---|
| Wash count | One number per service and billing cycle, `visitsPerPeriod` | No weekday rule such as "every Tuesday and Friday"; the count could not follow the calendar |
| Capacity | Six months reserved in crew minutes, whole cycles, one atomic hold | Right design. It planned only by count, and could not move or give back a whole plan |
| Visits | Every reserved visit written at purchase, about 52 per customer for two washes a week | Six months of records per customer, and every change had to touch all of them |
| Renewal | Paid by the customer from 3 days before a cycle, 3 days' grace | Did not know about visits that do not exist yet |
| Cancellation | Only auto-renewal could be turned off | No immediate end, no release of paid capacity |
| Change of days | Not available | |
| Coverage shortage | Extension failed quietly and was retried | Nobody was told |
| Crew | Chosen by Availability's planner at reservation | Preference for the customer's own crew applied within one plan only |

The legacy engine is still the default (`CAPACITY_ENGINE=legacy`). **Everything here applies to V2 plans.** Plans of the legacy engine keep their behaviour.

## 2. Service ownership and impact

| Service | Owns | Changed |
|---|---|---|
| Service Catalog | Packages, prices, wash rules, sales controls | Rule per included service, validation, derived counts, readiness check that supply serves every day a rule needs |
| Availability | Crew-minute inventory, reservations, crew choice | Plans by rule, prefers the customer's crews, releases a confirmed plan, moves later cycles to new days |
| Booking | Subscription, payment state, visits | Schedule and rule history, rolling generator, worker and queue, cancellation, change of days, exceptions, adoption of older plans |
| Partner BFF | Composition for partner apps | Manager outlook route |
| Event platform library | Shared contracts | `ServiceRecurrence`, two events, release and revision requests |
| Vendor | Crews, staff, commitments, overlap rules | Nothing |
| Identity, User, Vehicle | | Nothing |

There is no new service, no new table and no new index.

## 3. Decisions

**ADR-1. The package decides the entitlement.** Each included service is either `fixedPerBillingCycle` (exactly N washes) or `everyOccurrence` (every date of its weekday rule inside the paid cycle). A service without a rule keeps a fixed count, so existing packages do not change. Rejected: one platform-wide rule, which would silently change what customers get.

**ADR-2. Billing and wash frequency are separate.** The rule says how often; `billingPeriod` says when money is due. The price never follows the number of washes.

**ADR-3. A subscription keeps its own copy of the rules.** The purchase writes an immutable, versioned revision. Later package edits do not reach it. A change of days by the customer adds a revision.

**ADR-4. Reserve six months, write thirty days.** Availability holds the six-month reservation and stays the only truth about date and crew. Booking writes a visit when its date enters the horizon. Rejected: a new scheduling service, and calculating dates again in Booking, because two calculations can disagree.

**ADR-5. One worker per plan at a time.** A lease token sits on the plan's schedule row, and every visit write checks it in the same transaction. A plan change removes the token, so a running worker cannot write old facts afterwards. Visit ids are derived from the plan and the reserved wash, so a repeat cannot create a second record.

**ADR-6. A sparse due-work index, not a schedule per customer.** A minute job reads only what is due from `GSI2` and sends plan ids to SQS.

**ADR-7. No capacity later is an exception, not an ending.** Nothing already reserved is given up, the dates are reported to operations, and the extension is tried again daily.

**ADR-8. A count that cannot fit is refused early.** Ten fixed washes on weekends do not fit in a month with eight weekend days. Catalog refuses to publish such a package, and V2 refuses the purchase before payment (`RECURRENCE_INFEASIBLE`). The legacy engine, where payment has already happened when visits are written, continues on the next service day after the period. Neither puts the same service twice on one day.

**ADR-9. Cancelling never refunds.** The number of unused paid washes is recorded and an exception asks a person to decide, because no refund policy exists.

## 4. Recurring schedule model

```
Package (Catalog)
  included service: visitsPerPeriod, durationMinutes, recurrence?
    recurrence: weekly, interval 1-4, visitsPerWeek, daysOfWeek?, entitlementPolicy

Subscription (Booking)
  plan            status, billing cycles, paid cycles, coverage dates
  schedule        current rules, generatedThroughDate, nextGenerationAt, lease
  revision 1..n   immutable copy of the rules, with reason

Reservation (Availability)
  allocation      one per wash: date, crew, minutes, cycle, status

Visit (Booking)   one per wash, written when its date is within 30 days
```

Rules:

- `daysOfWeek` present: the package fixes the days. Absent: the customer picks exactly `visitsPerWeek` days that the visit window offers. One choice applies to the whole package.
- Weeks of an alternate-week rule are counted from the plan's first day and continue across billing cycles.
- Cycles are anchored on the first day; month ends clamp (31 January, 28 February, 31 March).
- Dates are civil dates in the window's timezone, `Asia/Kolkata` by default. Timestamps are UTC.
- Yearly and one-time packages cannot be reserved on V2, as before.

Dates of a subscription, returned as `coverage`:

| Field | Meaning |
|---|---|
| `endDate` | `null` while the plan renews |
| `paidThroughDate` | Last day covered by payment |
| `capacityReservedThroughDate` | Last day of reserved cycles |
| `visitGeneratedThroughDate` | Visits exist up to here |
| `nextBillingDate` | First day of the next unpaid cycle, or `null` |

Payment stays separate from visit status. A visit can be `SCHEDULED` and still not executable because its cycle is unpaid (`paymentEligibility: pendingRenewal`).

## 5. Capacity V2 integration

| Component | Use |
|---|---|
| Crew-minute buckets, inventory generation, daily horizon roll | Reused unchanged |
| Atomic hold, confirm, renewal confirm and release, reservation audit | Reused unchanged |
| `domain/recurrence.ts` | Extended to list the dates of a rule per service |
| `domain/allocation-planner.ts` | Extended to use only a service's own dates and to prefer crews that already serve the customer |
| Quote, renewal extension | Extended to carry the rule and crew preference |
| `releasePlanCapacity` | Extended to release a confirmed plan from a date |
| `schedule-revision.service.ts` | New. Reserves the new days of a cycle first, then gives back the old ones |

Nothing was replaced. Booking has no crew selection of its own: a visit copies the crew of its allocation (`assignedBy: capacityAllocation`). When an allocation moves to another crew, the next run updates the visit.

Crew rules in force come from Vendor and Availability: a crew cannot cover two communities at overlapping hours, travel buffers count, people shared by two crews cannot be double-booked, and minutes are shared across packages.
