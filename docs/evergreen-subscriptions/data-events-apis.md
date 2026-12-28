# Data, events and APIs

## 1. DynamoDB records

All in Booking's existing table. No index was added.

| Record | Keys | Purpose |
|---|---|---|
| Plan schedule | `CUSTOMER_PLAN#{planId}` / `SCHEDULE#CURRENT`; `GSI2 VISIT_GENERATION_DUE#{shard}` / `{nextGenerationAt}#...` | Current rules, cursor, lease. The index entry disappears when the plan has ended |
| Schedule revision | `CUSTOMER_PLAN#{planId}` / `SCHEDULE_REV#{0001}` | Immutable rule history |
| Plan exception | `CUSTOMER_PLAN#{planId}` / `OPS_EXCEPTION#{kind}`; `GSI2 OPS_EXCEPTION#{open or resolved}`; `GSI1 VENDOR#{vendorId}` / `PLAN_EXCEPTION#...` while open | One row per problem kind, reopened if it returns |
| Plan change outbox | Existing outbox pattern, `CustomerPlanChangeOutbox` | Written with the change, sent by the stream |

New optional fields on the plan: `generationStrategy`, `scheduleVersion`, `preferredServiceDays`, `offeredServiceDays`, `pendingScheduleChange`, `cancellation`, `billingCycles[].visitsByService`. Records without them stay readable.

| Question | Access |
|---|---|
| Which plans are due now? | Query `GSI2` per shard (8), oldest first |
| What does this plan need? | GetItem plan and schedule, Query visits; allocations from Availability by IAM call |
| Which plans need attention? | Query `GSI2 OPS_EXCEPTION#open` |
| Which problems does this vendor have? | Query `GSI1 VENDOR#{vendorId}` by prefix |
| What is a crew's work on a date? | Existing vendor and date index on visits |

The migration script reads plans page by page. No routine job scans.

Catalog stores `recurrence` inside `includedServices` of the package revision. Availability stores the rule in the allocation manifest.

## 2. Events

| Event | When | Idempotency key |
|---|---|---|
| `CustomerPlan.Cancelled` 1.0.0 (new) | With the cancellation's own write | `CustomerPlan.Cancelled:{planId}` |
| `CustomerPlan.ScheduleChanged` 1.0.0 (new) | When the new days are in force | `CustomerPlan.ScheduleChanged:{planId}:{scheduleVersion}` |
| `CustomerPlan.Activated` 1.0.0 | Unchanged. On rolling plans `visitCount` is the number written so far | `CustomerPlan.Activated:{planId}` |

Both new events come from `booking-service` through EventBridge and carry `aggregateVersion` for ordering. Nothing consumes them yet. Visit events are unchanged.

Queue message, internal: `{ schemaVersion: 1, planId, dueAt, correlationId }`. It holds no customer data.

## 3. API changes

Every change is additive. Errors use the existing envelope. Prices are whole rupees.

### Service Catalog

`POST /admin/packages`, `PATCH /admin/packages/{packageId}` (administrator). New optional `includedServices[].recurrence`:

```json
{ "serviceKey": "exterior_wash", "name": "Exterior wash", "categoryId": "car_wash", "durationMinutes": 10,
  "recurrence": { "frequency": "weekly", "interval": 1, "visitsPerWeek": 2, "daysOfWeek": ["TUE", "FRI"], "entitlementPolicy": "everyOccurrence" } }
```

| Validation | Result |
|---|---|
| `daysOfWeek` repeats a day or does not list `visitsPerWeek` days | 400 |
| Fixed count without `visitsPerPeriod`, or larger than the shortest cycle allows | 400 |
| `everyOccurrence` with a `visitsPerPeriod` that contradicts the rule | 400, with the right range |
| Rule with yearly billing, or a window that does not offer the days | 400 |
| Opening sales when vendor supply misses a day of the rule | 409 `SALES_PREREQUISITE_FAILED` |

**Behaviour change:** publishing now refuses a fixed count that does not fit the shortest cycle, also for packages without a rule. Packages already published stay on sale.

Responses add `recurrence` on the package: `entitlementPolicy` (or `mixed`), `visitsPerBillingCycle`, and for `everyOccurrence` also `maxVisitsPerBillingCycle` and `visitsPerCycleByService`.

### Booking

| Endpoint | Change | Auth |
|---|---|---|
| `POST /customer-plans/quotes` | Accepts `preferredServiceDays` (several days). Returns `entitlements` with policy and count | Customer |
| `POST /customer-plans` | Accepts `preferredServiceDays` | Customer, `Idempotency-Key` as before |
| `GET /customer-plans`, `GET /customer-plans/{planId}` | Adds `coverage`, `cancellation`, `scheduleVersion`, `scheduleChangePending`, status `CANCELLED` | Owner |
| `PATCH /customer-plans/{planId}` (new) | `{ "status": "CANCELLED", "reason"? }` or `{ "preferredServiceDays": [...] }`, never both | Owner or administrator |
| `GET /customer-plans/{planId}/visits` | `includeProjected=true` adds `projected`: reserved dates without a visit record, on the last page only | Owner |
| `GET /admin/customer-plans` | `exceptions=open` lists plans with `openExceptions` | Administrator |

`PATCH` is safe to repeat and needs no key: the second identical request changes nothing.

| Error on `PATCH` (409) | Meaning |
|---|---|
| `CAPACITY_UNAVAILABLE` | No crew on the new days; nothing changed |
| `SERVICE_DAY_NOT_OFFERED`, `SERVICE_DAYS_FIXED` | Day outside the package, or the package fixes its days |
| `SCHEDULE_CHANGE_NOT_AVAILABLE` | No later cycle to move |
| `RENEWAL_PAYMENT_IN_PROGRESS` | Retry shortly |
| `PLAN_NOT_PAID`, `PLAN_CANCELLED`, `PLAN_CHANGE_NOT_SUPPORTED`, `PLAN_NEEDS_REVIEW` | Not possible, legacy plan, or support must look first |

### Partner BFF

`GET /partner/{vendorId}/manager/outlook?date=&days=&communityId=` (new; vendor owner or administrator). Up to the planning horizon, 14 days by default. Returns `days[]` with visits and minutes grouped by crew, community and window, `paymentPending` counted apart, open `exceptions`, and Availability's `capacity` and `shortages`. The last two are `null`, never zero, when Availability cannot answer.

### Internal, IAM only

| Lambda | Change |
|---|---|
| Availability `extendRenewalCycles` | With `preferredDays` it moves later cycles to new days |
| Availability `releasePlanCapacity` | Can release a confirmed plan from a date |
| Booking `generatePlanVisits` | SQS worker. Direct invoke with `{ "planId": "..." }` repairs one plan |

None of these has an HTTP route.

### Consumer impact

Old clients keep working. One thing to know: on a rolling plan, `GET .../visits` returns about 30 days, not six months. A client that shows the whole calendar must ask for `includeProjected`.
