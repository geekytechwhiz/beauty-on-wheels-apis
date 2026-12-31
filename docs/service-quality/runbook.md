# Runbook: reviews and service quality

Nothing here has been run against AWS. Each deployment and switch needs explicit approval.

## Switches

| Switch | Service | Default | Effect |
|---|---|---|---|
| `PACKAGE_VISIT_EVENTS_ENABLED` | booking | `false` | Writes completion events |
| `PLAN_VISIT_REVIEW_OWNER` | booking | `booking` | `reviewService` makes Booking refuse new visit reviews |
| `QUALITY_CASE_ENABLED` | review | `false` | Customers can report problems |
| `REVIEW_WRITE_ENABLED` | review | `false` | Customers can submit. Also needs the switch above |
| `REVIEW_EDIT_ENABLED` | review | `false` | Customers can edit. Also needs both above |
| `DYNAMIC_TEMPLATES_ENABLED` | review | `false` | Forms per package or service. Off means the global form |
| `REVIEW_COMMUNITIES` | review | empty | Community ids, or `*`. Empty means nobody |

The review-service switches are deploy parameters, for example `--param="qualityCaseEnabled=true"`. The names are the switch names in camelCase.
A deployment without a parameter turns that switch off again, so pass all of them each time.
The Booking switches are environment variables of the deployment.

`REVIEW_CURSOR_SIGNING_SECRET` must be set at deployment, from the secret store. Without it, lists longer than one page fail.

## Rollout

1. Deploy booking-service. Check that the visit snapshot function exists.
2. Deploy review-service with every switch off.
3. Seed the global form. Run without `--apply` first and read the plan:
   `npx tsx apps/review-service/src/scripts/seed-review-templates.ts [--apply]`
4. Set `PACKAGE_VISIT_EVENTS_ENABLED=true`. Watch eligibility rows appear and the dead-letter queue stay empty. Customers see nothing yet.
5. **Stop here until Phase 3 is live and people are assigned to cases.**
6. Set `QUALITY_CASE_ENABLED=true` and one community in `REVIEW_COMMUNITIES`.
7. Set `PLAN_VISIT_REVIEW_OWNER=reviewService` in Booking and wait at least one minute for running requests.
8. Set `REVIEW_WRITE_ENABLED=true`, later `REVIEW_EDIT_ENABLED=true`.

**Step 7 must come before step 8.** The code does not enforce this order. In the wrong order, both services accept reviews for one visit.

## Rollback

| Problem | Action |
|---|---|
| Reviews misbehave | `REVIEW_WRITE_ENABLED=false`. Stored reviews stay readable |
| Wrong form | Publish a corrected version, or `DYNAMIC_TEMPLATES_ENABLED=false` |
| Completion events cause trouble | `PACKAGE_VISIT_EVENTS_ENABLED=false`. Eligibility is then created when a customer opens the visit |
| Back to Booking reviews | Turn off `REVIEW_WRITE_ENABLED` first, then set the owner to `booking`. Visits reviewed in between could be reviewed again, so prefer leaving Booking closed |

Do not delete the review table. It is kept when the stack is removed.

## Alarms

| Alarm | Meaning | Action |
|---|---|---|
| `…-review-visit-events-dlq-depth` | Visit events failed repeatedly | Fix the cause, then redrive the queue. Repeats are safe |
| `…-review-visit-events-age` | Events have waited more than 15 minutes | Check that Booking's snapshot function answers |
| `…-review-outbox-sweep-errors` | Review events cannot be published | Check the event bus. The job retries every 5 minutes |

The alarms have no recipient yet. Add one before step 4.

## Migration of old visit reviews

`apps/booking-service/src/scripts/report-plan-visit-reviews.ts` reads Booking's table and prints counts and review ids. It has no write option and has not been run on real data.
An import is Phase 6 work. It must mark rows `backfill`, keep the original times, and create no cases or prompts.
One-time booking reviews stay in Booking.

## Local tests

Without the endpoint variable, 59 of the 92 review-service tests are skipped. A full run reports 92 passed and none skipped.

```sh
# DynamoDB Local on port 8765
CAPACITY_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest -c apps/review-service/jest.config.cts
BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest -c apps/booking-service/jest.config.cts visit-review-integration
```
