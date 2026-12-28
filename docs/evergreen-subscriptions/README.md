# Evergreen subscriptions, rolling washes and Capacity V2

Written 27 December 2026 for the working tree on branch `code-gen` (HEAD `4ce219df`, everything uncommitted). It builds on [evergreen packages](../evergreen-capacity-v2/final-report.md) and [workforce capacity](../workforce-capacity/README.md).

| Deliverable from the brief | Where |
|---|---|
| 1 Architecture assessment, 2 Service ownership and impact, 3 Decision records, 4 Recurring schedule model, 6 Capacity V2 integration | [architecture.md](architecture.md) |
| 5 DynamoDB entities and access patterns, 7 Events, 8 API changes | [data-events-apis.md](data-events-apis.md) |
| 9 Background jobs, 10 Migration and rollback, 12 Performance, 13 Runbook | [operations.md](operations.md) |
| 11 Acceptance test traceability | [acceptance.md](acceptance.md) |
| 14 Client application handover | [client-handover.md](client-handover.md) |
| 15 Final implementation report | [final-report.md](final-report.md) |

API files: `api-spec/OpenAPI/<service>/openapi.json` and `api-spec/Postman/<service>/postman.json` for Booking, Service Catalog, Availability and Partner BFF.
