# Carish customer reviews and service quality

**State on 29 December 2026:** Phases 0 to 2 are done locally. Nothing is deployed and every switch is off.

- [Phase 0 gap matrix](./phase-0-gap-matrix.md): what existed, what can be reused, test baselines
- [ADR-001 review-service](./adr-001-review-service.md): ownership, consistency, cutover, deviations
- [Phases 1 and 2](./phases-1-2-backend.md): what is built, access patterns, events, acceptance evidence
- [Decisions and next phases](./decisions-and-plan.md): approvals needed, phased change list
- [Runbook](./runbook.md): rollout, rollback, migration, alarms

The API contract is generated from `apps/review-service/serverless.yml` into `openapi.json` and `postman.json` beside it.
Source code takes precedence over the exported contracts.
