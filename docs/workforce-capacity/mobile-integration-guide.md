# Mobile integration guide

The mobile apps were not changed. Existing calls keep working. Field details are in the OpenAPI files.

## Partner App

### Owner or manager

| Screen | Call |
|---|---|
| People, teams and coverage | `GET /vendors/{vendorId}/workforce-summary` |
| Add a person to a team, or plan an end date | `POST /vendors/{vendorId}/crews/{crewId}/members`, `PATCH .../members/{staffId}` |
| Working hours and skills | `PUT /vendors/{vendorId}/staff/{staffId}/work-schedule` |
| Where a team works | `GET`, `POST /vendors/{vendorId}/team-coverages`, `PATCH .../{coverageId}`, `POST .../actions/{suspend, resume, terminate}` |
| "Would this work?" before saving | `POST /vendors/{vendorId}/team-coverages/validate` |
| Can we take this proposal? | `GET /vendors/{vendorId}/capacity-proposals/{proposalId}/feasibility` |
| Accept | The existing accept route. For `capacityMode: WORKFORCE_BASED` send no `crewIds`. Send `teamId` to choose another team |
| Minutes, limits and shortages | `GET /partner/{vendorId}/capacity` on the Partner BFF |

Rules for the app:

- Remove the screens that assign customers to a crew one by one. Keep reassignment as an exception.
- A 409 lists conflicts in `error.details`. Show team, community, hours and people from there.
- Send an `Idempotency-Key` with each write. Keep it for retries of the same action.
- Send the `version` that was read when changing coverage.
- A crew may have one person. `staffIds` still holds today's members.
- `endDate` can be `null`. Show "Until discontinued".

### Staff

1. `POST /customer-plans/{planId}/visits/{visitId}/start` starts a visit and takes a place on the team.
2. On `VISIT_ALREADY_CLAIMED` refresh the visit and say that a colleague has it.
3. A visit with `requiredWorkers: 2` has two places. The second person joins with start.
4. `POST /customer-plans/{planId}/visits/{visitId}/complete` completes the visit.

## Customer App

Nothing is required. Quote, purchase, payment and renewal keep their contracts.

- The customer never sees or picks a team.
- `endDate` of a package or offer may be absent.
- Sold out can now come from people or from the daily limit. The code stays the same.
- A visit shows a crew as soon as it is scheduled.
