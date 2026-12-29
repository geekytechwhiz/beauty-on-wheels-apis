# API changes

Full schemas are in `api-spec/OpenAPI` and `api-spec/Postman`. All routes use the existing authorizer. All errors use the existing envelope, and conflicts are listed in `error.details`.

**Access:** "Read" is the owner, active staff with the read permission, or an administrator. "Manage" is the owner, a manager or an administrator. Another vendor's user gets 403.

## New routes

### Vendor

| Route | Access | Notes |
|---|---|---|
| `GET /vendors/{vendorId}/workforce-summary` | Read | Teams, members, schedules, coverage, conflicts. No phone or email |
| `GET /vendors/{vendorId}/workforce-changes` | Read | Audit, newest first. `limit`, `cursor` |
| `GET /vendors/{vendorId}/workforce-settings` | Read | |
| `PUT /vendors/{vendorId}/workforce-settings` | Manage | Travel buffer 0 to 240 minutes, planned use, daily and weekly limits |
| `POST /vendors/{vendorId}/crews/{crewId}/members` | Manage | `staffId`, optional dates |
| `PATCH /vendors/{vendorId}/crews/{crewId}/members/{staffId}` | Manage | Ends or moves a membership |
| `PUT /vendors/{vendorId}/staff/{staffId}/work-schedule` | Manage | Days, hours, breaks, limits, `offeringIds`. `null` removes the schedule |
| `GET /vendors/{vendorId}/team-coverages` | Read | |
| `POST /vendors/{vendorId}/team-coverages` | Manage | `Idempotency-Key` required |
| `POST /vendors/{vendorId}/team-coverages/validate` | Read | Dry run for one team or all |
| `GET /vendors/{vendorId}/team-coverages/{coverageId}` | Read | With commitments and conflicts |
| `PATCH /vendors/{vendorId}/team-coverages/{coverageId}` | Manage | `version` required. Taking hours away from commitments needs an administrator and `confirmImpact` |
| `POST .../team-coverages/{coverageId}/actions/{action}` | Manage | `suspend`, `resume`, `terminate` with `version` and `reason` |
| `GET /communities/{communityId}/team-coverages` | Administrator | All vendors. `status`, `limit`, `cursor` |
| `POST /capacity-proposals/feasibility` | Administrator | Checks a proposal before it is created |
| `GET /vendors/{vendorId}/capacity-proposals/{proposalId}/feasibility` | Owner, or staff with `communities:manage` | Optional `teamId` |

Errors: 400 validation, `INVALID_MEMBERSHIP_PERIOD`, `MEMBERSHIP_PERIOD_OVERLAP`. 409 the codes in [architecture](architecture-and-data.md#overlap-rule), `COVERAGE_ALREADY_STARTED`, `COVERAGE_HAS_COMMITMENTS`, `WORKFORCE_CHANGE_TOO_LARGE`, and `WORKFORCE_CHANGED`, which is safe to retry.

Writes answer `meta.conflicts` (warnings, for example a shortfall) and `meta.republishedCommitmentIds`.

### Availability

| Route | Access | Notes |
|---|---|---|
| `GET /capacity/overview` | Administrator | `vendorId` or `communityId`, `fromDate`, `toDate`. 93 days for a vendor, 31 for a community |
| `GET /capacity/pools/{capacityPoolId}/calendar` | Administrator | Each person's time per day, 31 days at most |
| `GET /capacity/issues` | Administrator | Open shortages and conflicts. `kind`, `limit`, `cursor` |
| `getVendorCapacityOverview` | IAM only | For the Partner BFF |

### Partner BFF

`GET /partner/{vendorId}/capacity`: owner, or staff with `communities:manage`. Always reads the authorized vendor.

## Changed routes

| Route | Change | Old clients |
|---|---|---|
| `POST /vendors` | Creates the default team too | No effect |
| `POST`, `PATCH .../crews` | One person is enough. New `equipmentIds`, `isDefault`, `members`. The overlap check runs | A clash that was accepted before can now answer 409 |
| `DELETE .../crews/{crewId}`, staff deactivation | Use the vendor lock | No effect |
| `POST /capacity-proposals`, revise, counter | `capacityTerms.capacityMode`, `visitWindowId`, optional `endDate` for team supply | Crew-unit proposals are unchanged |
| Accept proposal | Picks the team. Optional `teamId` | Crew-unit acceptance is unchanged |
| Commitments, change requests | `serviceWindow.endDate` can be `null`; `salesBlocked`; hours of team supply are changed on the coverage | Clients must accept `null` |
| `PATCH /vendors/{vendorId}/status`, approve; coverage approval | Stop or restore new sales on team commitments. Repeating the request repairs an interrupted one | No effect |
| `POST .../start` | Takes a place. 409 `VISIT_ALREADY_CLAIMED` when a colleague holds the last one | A new error code on an existing status |
| `POST .../reassign`, `GET .../eligible-crews` | One active member is enough. Claims are cleared on a move | No effect |
| Package routes in Catalog | `includedServices[].requiredWorkers`, 1 to 10 | Optional |

`GET /staff/me/package-visits` and `GET /vendors/{vendorId}/home-summary` have been removed. `POST /staff/me/package-visits/{visitId}/start`, `/complete` and `/miss` remain, and now require active membership of the visit's crew. `GET` and `PUT /vendors/{vendorId}/package-visits/assignments` remain the owner crew-assignment board.
