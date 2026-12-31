# Decisions and next phases

## Needs product approval before activation

| Topic | Local default | Where |
|---|---|---|
| Ask for a review before the completion check is finished | Yes, never described as verified | Eligibility rule |
| Review window | 7 days from completion | Review policy |
| Edit window | 48 hours, never past the review window | Review policy |
| Issue reports per customer per day | 10 | Review policy |
| Editing after the completion was rejected | Allowed while the edit window is open | Review service |
| Mapping of `serviceKey` to exterior, interior and full forms | None, global form only | Seed option `--service-map` |
| Malayalam texts | English shown until translations are reviewed | Templates |
| Severity, response times and who may see cases | Severity is set, no response time, no staff access | Phase 3 |
| Prompt frequency and quiet hours | Not built | Phase 5 |
| Retention of comments | Kept, no automatic removal | Phase 3 |
| Attachments, loyalty | Not built | Phase 7 |

## Decided for the local build

| Decision | Reason |
|---|---|
| Report body is `{subject: {type, planId, visitId}, issueCode, description?}` | **To confirm.** The brief's exact example was no longer available when this was built |
| Reports join per visit and problem group: damage, service not performed, everything else | One incident, one case. A new report reopens a resolved case |
| An unchanged edit writes nothing | No empty revisions |
| The published global form cannot be archived | Every visit needs a form. Publish a new version to go back |
| Accepting reviews requires case handling to be on | A low rating must have someone to answer it. Enforced in code |
| Booking's completion check is translated to `pendingReview`, `approved`, `rejected` | Workspace wire format |
| Contracts are generated `openapi.json` and `postman.json` | Convention of this repository |

## Phased change list

| Phase | Owner | Change | Data access | Done when |
|---|---|---|---|---|
| 1, 2 | review-service, booking-service | See [Phases 1 and 2](./phases-1-2-backend.md) | Built | Done locally |
| 3 | review-service | Case evaluator for low ratings, staff routes for reviews, cases and metrics, repeat-incident alert | Consumes its own `Review.*` events. New GSI1 partitions for case status and community | A low rating reaches a named person in time |
| 3 | authorizer, identity | Permission for review staff | None | Staff access without full admin rights |
| 4 | carish-admin | Case queue, review list, template editor | `/admin/*` only | Staff handle a case end to end |
| 4 | Customer app | Review sheet, history, problem report. Remove dummy completion data | `/me/*` only | Submit in two taps on a device |
| 5 | notification-service | Review prompt with limits and quiet hours | Consumes review events; asks review-service before sending | Never prompts a reviewed or expired visit |
| 5 | partner-bff, Partner app | Quality summary for the partner's own scope | review-service read model, scope from sign-in | No customer identity shown |
| 6 | Operations | Pilot in one community, import of old visit reviews | [Runbook](./runbook.md) | Approved by product |

**Phase 3 comes before any customer sees a review form.** Phases 4 and 5 can be built in parallel after it.
