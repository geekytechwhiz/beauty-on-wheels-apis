# Handover report

26 December 2026, branch `code-gen`. **Everything is in the working tree. Nothing was committed, pushed or deployed, and no DEV or production data was changed.**

## Result

A partner now runs people, teams and community schedules. The platform finds conflicts, picks the team, counts the time each person can sell, assigns each customer's visits and offers them to the team as a shared queue. The code and its tests are complete for the backend and the Admin Web. It has not run on AWS.

## Status

| Status | Items |
|---|---|
| **Implemented** | Default team. Dated membership. Personal hours and skills. Team coverage. Overlap checks for people, equipment, travel time and working hours. Feasibility before and during a proposal. Automatic team choice. A lane per person, daily limits per package, moving work to colleagues, shortage event. Automatic assignment, claim and release. Sales stop when a vendor or community approval is suspended. Admin screens. Migration and backfill scripts |
| **Reused** | Crew as the team. Commitment revisions and outbox. Six-month inventory, reservations, renewals, transfer and reconciliation. Evergreen packages and sales controls. Purchase and payment |
| **Modified** | Crew, proposal, commitment, change request, vendor status, coverage approval, staff visit and package routes. All changes are additive, see [API changes](api-changes.md) |
| **Deprecated** | Daily manual assignment and crew-unit proposals. Both still work, see the [retirement plan](migration-and-deployment.md#retiring-old-endpoints) |
| **Pending migration** | Existing crew-unit commitments must be re-issued as team proposals. Default teams for existing vendors need the script |
| **Blocked** | Vendor packaging check: needs AWS credentials |
| **Not tested** | Anything on AWS. The journey across deployed services. Real load. Old mobile versions against the new backend. Rollback of a deployment |
| **Not deployed** | Everything |

## Differences from the brief

1. **No conversion of commitments.** It would change what partners agreed to. The script lists them for re-issue.
2. **Fewer events.** Only `CapacityShortfallDetected` is new. Changes in teams are audited and republish the commitment.
3. **Work moves by itself only inside the same team.** Another team needs a person's decision.
4. **Leave is not part of the feasibility check.** Availability owns it and applies it to the inventory.
5. **Overnight schedules** are checked for overlap, but a commitment cannot run past midnight yet.
6. **Claiming is optional,** so installed staff apps keep working.
7. **Partner details** got one new tab with sections, not five tabs.
8. **The capacity dashboard** starts from a partner or a community. There is no total for the whole platform, and no count of vendors or teams across it.
9. **Severity, root cause and resolution history** are not shown for shortages. The screen shows type, dates, missing time and where to act.
10. **No alarms or metrics** were added for shortages, conflicts or contention, only logs.

## Assumptions

- 30 minutes of travel, 80% planned use, 9 hours a day and 48 hours a week, until a partner changes them.
- A person without own hours works whenever the team works.
- A visit of two people needs both at the same time, from one team.
- The time zone is Asia/Kolkata unless the coverage says otherwise.

## Risks

| Risk | What to do |
|---|---|
| Vendor may exceed a CloudFormation limit | Package with DEV credentials first |
| Booking has 497 of 500 resources | Split the stack before its next feature |
| 109 old Vendor test failures hide regressions in sign-in and ownership | Repair them |
| Vendor deployed before Availability: events are refused | Follow the [order](migration-and-deployment.md#order-of-deployment) |
| A team with more than about 30 commitments cannot be changed in one step | Use more teams. The service says so |
| Two older staff routes write the whole staff row, so a simultaneous schedule change could be lost | Move them to attribute updates |
| Backend working tree holds other uncommitted work | Review the diff by file. For Vendor's `serverless.yml` use `git diff --patience`, which shows 2,664 added lines and 6 removed |

## Next steps

1. Review and commit.
2. Package Vendor with DEV credentials.
3. Approve the DEV deployment and the migration dry run.
4. Run the [smoke test](migration-and-deployment.md#smoke-test-after-deployment).
