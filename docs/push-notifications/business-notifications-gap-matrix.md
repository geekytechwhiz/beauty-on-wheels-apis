# 30 business notifications: Phase 0 gap matrix

Checked on 30 December 2026 against the working tree on branch `code-gen`, the mobile repository `beauty-on-wheels-mobile`, and a read-only look at the DEV account. Source code is the evidence. "Existing" means it is in the code today, not that it is switched on.

> This is the state before the work started. The result is in [business-notifications-report.md](./business-notifications-report.md).

## Summary

- The notification pipeline exists and is reused: durable inbox, dedup, dispatch outbox, device registry, retries, receipts, EventBridge rule, SQS queues, dead letter queues and alarms.
- Two of the 30 rules exist in the backend today: C01 (as `CUS-07`) and C12 (as `CUS-14`). Neither is enabled.
- No rule reaches a phone today. The only push provider in the service is a fake, every DEV flag is off, and neither app reads the notification inbox.
- Two rules depend on business behaviour that does not exist or is only partly there; see "Domain gaps".

## Matrix

"Consumer" is notification-service. "Apps" is shown in the status only where the backend is otherwise ready, because every rule lacks app support today.

| Rule | Business trigger | Source service | Existing event | Existing publisher | Existing consumer | Required changes | Status |
|---|---|---|---|---|---|---|---|
| C01 | Subscription activated | Booking | `CustomerPlan.Activated` | Yes, V2 activation outbox. The legacy payment path does not write one | Yes, rule `CUS-07` | Rename to C01, new copy, app route | MOBILE_INTEGRATION_MISSING |
| C02 | Initial schedule confirmed | Booking | `CustomerPlan.Activated` carries `visitCount` | Yes, same event | No | Second rule on the same event, grouped, not one per visit | CONSUMER_MISSING, TEMPLATE_MISSING |
| C03 | Paid visit is tomorrow | Booking | None needed; state is read when due | n/a | No | Scheduled run over the date index (GSI4) | SCHEDULER_MISSING |
| C04 | Visit moves to IN_PROGRESS | Booking | None. `applyStart` saves without an outbox row | No | No | `PackageVisit.Started` in the start transaction | EVENT_MISSING |
| C05 | Visit moves to COMPLETED | Booking | `PackageVisit.Completed` | Yes, behind `PACKAGE_VISIT_EVENTS_ENABLED`, unset on DEV | review-service only | Rule, copy, review deep link | CONSUMER_MISSING, TEMPLATE_MISSING |
| C06 | Visit date or window changes | Booking | None per visit. `CustomerPlan.ScheduleChanged` covers whole-plan changes | Plan level only | No | `PackageVisit.Rescheduled` from reschedule, bulk assign and transfer | EVENT_MISSING |
| C07 | One visit cancelled | Booking | None | No | No | `PackageVisit.Cancelled` from the single-visit cancel only | EVENT_MISSING |
| C08 | Crew reports an access problem | Booking (vendor issues) | None | No | No | `VisitIssue.Reported` in the issue transaction | EVENT_MISSING |
| C09 | Renewal opens 3 days before the cycle | Booking | None. The renewal worker already moves SCHEDULED to DUE on `RENEWAL_LEAD_DAYS=3` | State only | No | `CustomerPlan.RenewalDue` with that save | EVENT_MISSING |
| C10 | Renewal paid | Booking | None | State only (`fulfilRenewal`) | No | `CustomerPlan.Renewed` with that save | EVENT_MISSING |
| C11 | Payment definitively failed | Booking | None | State only (`recordPaymentFailure`) | No | `CustomerPlan.PaymentFailed` with that save | EVENT_MISSING |
| C12 | Subscription cancelled | Booking | `CustomerPlan.Cancelled` | Yes | Yes, rule `CUS-14` | Rename to C12, app route | MOBILE_INTEGRATION_MISSING |
| M01 | Proposal sent to the vendor | Vendor | None | State only (SENT) | No | `CapacityProposal.Sent` through the existing vendor outbox | EVENT_MISSING |
| M02 | Proposal deadline near | Vendor | None; expiry is lazy | n/a | No | Scheduled read of SENT proposals (GSI1) | SCHEDULER_MISSING |
| M03 | Commitment activated | Vendor | `VendorCommitmentActivated` | Yes, for crew-minute commitments | No | Rule, manager recipient lookup | CONSUMER_MISSING, TEMPLATE_MISSING |
| M04 | Tomorrow's operations | Booking, Availability | None needed | n/a | No | Scheduled run, one summary per vendor | SCHEDULER_MISSING |
| M05 | Today's operations | Booking | None needed | n/a | No | Scheduled run before the first window | SCHEDULER_MISSING |
| M06 | Unavailable staff affects scheduled work | Availability | None. `declare` saves state and history only | No | No | Availability event, then a check against assigned visits | EVENT_MISSING |
| M07 | Crew below its required strength | Vendor, Availability | None | n/a | No | Readiness run at 6:30 PM, grouped by crew, date and window | SCHEDULER_MISSING |
| M08 | Crew-minute shortfall | Availability | `CapacityShortfallDetected` | Yes, only when the amount changes. Sent directly, without an outbox | No | Rule, manager recipient lookup | CONSUMER_MISSING, TEMPLATE_MISSING |
| M09 | Visits left without a crew | Booking | None | State only | No | Derived from unassigned visits in the readiness run | SCHEDULER_MISSING |
| M10 | Operational or quality exception | Booking, Review | `QualityCase.Opened`; none for vendor issues | review-service, yes | No | Rule on both. No quality-case-resolved event exists | PARTIALLY_IMPLEMENTED |
| S01 | Availability request | Availability | None needed | n/a | No | Scheduled run at 4:00 PM for staff not confirmed | SCHEDULER_MISSING |
| S02 | Availability reminder | Availability | None needed | n/a | No | Scheduled run at 6:00 PM, only if still not confirmed | SCHEDULER_MISSING |
| S03 | Tomorrow's workload | Booking | None needed | n/a | No | Scheduled run, one summary per person | SCHEDULER_MISSING |
| S04 | Today's workload | Booking | None needed | n/a | No | Scheduled run before the first window | SCHEDULER_MISSING |
| S05 | Crew assignment changed | Booking | None. Assignment history rows exist | No | No | `PackageVisit.CrewAssignmentChanged` in the assignment transaction | EVENT_MISSING |
| S06 | Assigned work cancelled or taken away | Booking | None | No | No | Same event, plus `PackageVisit.Cancelled` | EVENT_MISSING |
| S07 | Service window about to start | Booking | None needed | n/a | No | Scheduled run, only where the window has a stored start time | SCHEDULER_MISSING |
| S08 | Operations responds to a reported issue | Booking (vendor issues) | None | State only (`opsAction`) | No | `VisitIssue.Updated` in the action transaction | EVENT_MISSING |

## Reused as is

| Need | Existing piece |
|---|---|
| Inbox, unread count, dedup, dispatch outbox | `apps/notification-service/src/repositories/inbox.repository.ts` |
| Devices and token ownership | `devices.service.ts` in the same service |
| Quiet hours, preference and recipient recheck before sending | `delivery.service.ts` |
| Booking transactional outbox and stream publisher | `domain/visit-events.ts`, `handlers/booking-confirmed-event.ts` |
| Vendor outbox, stream router and replay | `capacity-commitment-outbox.*` |
| Due-work queries by date | Booking GSI4 `OPS_SCHEDULE#{date}` |
| Staff availability by day | Availability `getVendorStaffAvailability` |

## Domain gaps

1. **V2 visits cannot be cancelled or rescheduled one at a time.** `v2-visit-rules.ts` refuses it. C07 therefore fires only for legacy visits, and C06 fires for V2 only through a manager's transfer.
2. **No event when a quality case or capacity shortfall is resolved.** M08 and the quality part of M10 cannot clear their action-required state until the owner service emits one.
3. **Managers are the vendor owner only.** Operational access has the roles owner and staff, so M01 to M10 go to the owner.
4. **Commitments that are not crew-minute based emit no event**, so M03 covers crew-minute commitments only.

## Needed outside the code

- `USER_BASE_URL`, `VENDOR_BASE_URL` and `EXPO_PROJECT_IDS_PARTNER` are empty on DEV. Partner access and push delivery refuse to run without them.
- The partner app has no push library or Firebase configuration, so it needs a new native build.
- Malayalam copy needs a fluent reviewer. Until then it falls back to English.
- Switching on any rule needs an approved DEV deployment and testing on physical phones.
