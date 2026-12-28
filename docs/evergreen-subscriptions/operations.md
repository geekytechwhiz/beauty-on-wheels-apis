# Jobs, migration, performance and runbook

## 1. Background jobs

| Job | Trigger | Work |
|---|---|---|
| `recoverPlanCheckouts` (Booking, existing) | Every minute | Now also hands out plans whose visits are due, up to 1,000 per run |
| `generatePlanVisits` (Booking, new) | SQS, batch 10, at most 10 at once | Compares one plan's reservation with its visits and writes the difference |
| Inventory horizon roll (Availability, existing) | Daily schedule | Keeps six months of crew minutes ahead |
| Renewal extension (Booking calls Availability, existing) | From the minute job | Adds the next cycle when the horizon reaches it |

How a plan is processed:

1. The minute job reads due plans from 8 index shards, moves each one out of sight so another dispatcher skips it, and sends its id to the queue. A lost message is picked up again after that pause.
2. The worker takes a 90-second lease on the plan and reads the reservation and the stored visits.
3. It writes missing visits, corrects changed ones and closes released ones. Every write checks the lease.
4. Only after all writes succeed does `generatedThroughDate` move.
5. The next look is the day the next wash enters the horizon, and at least every 7 days. That weekly look is the reconciliation.

Each plan has a fixed offset of up to four hours after local midnight, so the daily work is spread out. A failed plan is retried from its own schedule with growing pauses; after three failures an exception opens. A message that cannot be read goes to the dead-letter queue after three attempts.

| Setting (Booking) | Default | Meaning |
|---|---|---|
| `VISIT_GENERATION_STRATEGY` | `rollingGenerationV2` | `legacyPregenerated` writes all visits at purchase, for new plans |
| `ROLLING_GENERATION_COMMUNITIES` | empty | Limits rolling to listed communities; empty means all |
| `VISIT_GENERATION_HORIZON_DAYS` | 30 | Days of visits kept ahead |
| `CREW_PLANNING_HORIZON_DAYS` | 14 | Days in the manager outlook |

The six-month reservation horizon is the existing `CAPACITY_HORIZON_MONTHS` in Availability. The brief calls it `CAPACITY_RESERVATION_HORIZON_MONTHS`; the name was kept so one setting does not become two.

## 2. Deployment order

1. Availability, 2. Service Catalog, 3. Booking, 4. Partner BFF, 5. admin and mobile apps.

Booking calls operations that only the new Availability has, so Availability must be first. Until a community is activated on V2, nothing changes for its customers. Booking's stack is at 495 of CloudFormation's 500 resources: **the next added route or function needs a split stack first.**

## 3. Migration

| Plan | Treatment |
|---|---|
| New V2 plan | Rolling from purchase |
| Existing paid V2 plan | Unchanged until adopted by the script. Cancelling it or changing its days adopts it first |
| Legacy engine plan | Not eligible, stays readable and unchanged |

Adoption keeps every stored visit and its id, matches each to its reserved wash, and only adds a schedule, a revision and a marker. Nothing is deleted. A plan that contradicts its reservation, or whose billing cycles cannot be established, is reported as `needsReview` and left alone.

Dry run (default, writes nothing):

```bash
DYNAMODB_TABLE_NAME=<table> pnpm exec tsx apps/booking-service/src/scripts/migrate-rolling-generation.ts --table <table> --community <communityId>
```

Order: dry run for one plan, dry run for one community, resolve `needsReview`, then the same command with `--apply --confirm-table <table>`. Use `--cursor` from the report to go on. **Applying writes to the shared table and needs the owner's approval.**

Rollback:

- New purchases: set `VISIT_GENERATION_STRATEGY=legacyPregenerated`. Plans already rolling continue to be served.
- Adopted or rolling plans: the script with `--revert --apply --confirm-table <table>` writes every reserved visit that has no record and removes the marker.
- Do not roll Booking back to the old code while rolling plans exist. Revert them first, otherwise nobody writes their later visits.

## 4. Performance

Measured on DynamoDB Local on 27 December 2026. The counts are evidence; the times say nothing about AWS.

| Schedules | Due | Index reads | Handed out twice | Time |
|---|---|---|---|---|
| 1,000 | 100 | 32 | 0 | 0.1 s |
| 10,000 | 1,000 | 62 | 0 | 0.7 s |
| 100,000 | 10,000 | 266 | 0 | 3.7 s |

Reads grow with the work that is due, not with the number of customers. A one-day step for 300 plans wrote exactly 300 visits, and a second delivery wrote none.

Estimated, not measured: with two washes a week, a plan is due about twice a week. 100,000 plans give about 29,000 plan runs a day. The dispatcher's ceiling of 1,000 a minute covers that in about 30 minutes, and the four-hour spread keeps it below that. Ten workers at an assumed one second per plan do 36,000 an hour.

Limits to know:

- One pool sells its busiest day through conditional writes. When many customers buy in the same second, some are refused although places remain, because buyers who block each other half way all give their part back. In the test, 34 simultaneous buyers for 28 places first sold 14; the remaining 14 sold on a second try. It never oversells.
- A plan's visits and allocations are read whole. A daily wash for six months is about 180 rows.
- Offline packaging checks the template only. Lambda concurrency, throttling and cost on AWS were not measured.

## 5. Runbook

Metrics are in the existing Booking checkout namespace.

| Signal | Meaning | Do |
|---|---|---|
| Alarm `booking-visit-generation-dlq-depth-<stage>` | Unreadable message or repeated crash | Read the message, fix the cause, redrive. Redrive is safe: a finished plan writes nothing |
| `PlanVisitGenerationLagMinutes` above 60 | Workers are behind | Check worker errors and concurrency |
| `PlanVisitGenerationFailed` | A plan could not be processed | It retries by itself. After three failures see `generationFailed` |
| `PlanVisitsGeneratedLate` | A visit was written after its date | Look for an outage before that date; the visit still needs a decision |
| `PlanVisitReconciliationRepairs` steadily above 0 | Something changes visits outside the normal way | Find the writer |
| `PlanExceptionOpened` | A person is needed | `GET /admin/customer-plans?exceptions=open` |

Only the dead-letter alarm exists. Alarms on lag and exceptions are recommended, but each uses one of the five resources left.

| Exception | Do |
|---|---|
| `coverageMissing` | Later cycles have no crew. Extend the commitment or add a crew. It is tried again daily and closes by itself |
| `generationFailed` | Read `code`, usually Availability unreachable |
| `visitMismatch` | Compare the visit with the reservation; no worker changes it |
| `scheduleChangeIncomplete` | Some later cycles stayed on the old days. Add capacity, or agree with the customer |
| `cancellationReview` | Unused paid washes. Decide about a refund by hand |

Repair one plan: invoke `generatePlanVisits` directly with `{"planId":"<planId>"}` as an authorized IAM user. Running it again is harmless.
