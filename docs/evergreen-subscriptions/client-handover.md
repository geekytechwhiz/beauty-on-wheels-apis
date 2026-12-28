# Client application handover

No client code was changed. Details of each endpoint are in [data-events-apis.md](data-events-apis.md) and the OpenAPI files.

## Admin Web Portal

| Priority | Change |
|---|---|
| Required | Package form, per included service: choose "Fixed number of washes" (`visitsPerPeriod`) or "Every service day" (`recurrence` with `everyOccurrence`). Fields: washes per week, every N weeks, fixed days or "customer chooses". Do not send `visitsPerPeriod` with "Every service day" |
| Required | Show the 400 message when a count does not fit. Example: 10 washes on weekends cannot be published, because the shortest month has 8 weekend days |
| Required | Show the count as a range when `maxVisitsPerBillingCycle` is present, and say that the price does not change |
| Recommended | "Needs attention" list from `GET /admin/customer-plans?exceptions=open` |
| Recommended | Cancel a plan with `PATCH /customer-plans/{planId}`; tell the operator that nothing is refunded automatically and show `unusedPaidVisits` |

## Customer Mobile App

| Priority | Change |
|---|---|
| Required for packages where the customer chooses several days | Let the customer pick exactly `visitsPerWeek` days and send `preferredServiceDays`. `preferredServiceDay` still works for one day |
| Required before showing a six-month calendar | Ask for `includeProjected=true` and show `projected` dates as planned, not as bookings. They have no visit id and cannot be opened |
| Required | Before payment show `entitlements` (policy and count), `schedule` and `totalMinor` from the quote. For `everyOccurrence` say that the number follows the calendar |
| Required | Handle plan status `CANCELLED` |
| Recommended | Show `coverage`: paid until, next payment. `endDate: null` means it continues |
| Recommended | Change days and cancel with `PATCH /customer-plans/{planId}`. Changes apply from the next cycle. While `scheduleChangePending` is true, say it is being processed |
| Note | A visit with `paymentEligibility: pendingRenewal` is planned but not yet paid. There is still no automatic debit or reminder |

## Partner Manager App

| Priority | Change |
|---|---|
| Recommended | Planning screen from `GET /partner/{vendorId}/manager/outlook`: work per day by crew and community beside working minutes |
| Required if used | `capacity` or `shortages` `null` means unknown, never zero. Show `paymentPending` apart from confirmed work |
| Note | New customers are assigned automatically. The manager acts on `exceptions` and `shortages` only |
| Note | Visits exist about 30 days ahead. Empty dates beyond that are not free dates |

## Partner Staff App

No change is required. Staff keep receiving only their own crew's paid work, through the same endpoints. Unpaid renewals stay hidden, and starting one is refused by the server.
