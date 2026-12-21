# Service catalog — DynamoDB

## Table

- Name: `service-catalog-service-${stage}-service-catalog`
- Keys: `PK` (HASH), `SK` (RANGE)
- Defined in `apps/service-catalog-service/serverless.yml`
- Env: `DYNAMODB_TABLE_NAME`

## Ownership

| Kind | Owner | Notes |
| --- | --- | --- |
| Master categories | Platform | `PK = CAT#<categoryId>`, `SK = META`. No `vendorId`. |
| Provider offerings (`OFFERING`) | Vendor | Create/update via authenticated provider (`/vendors/me`). |
| Legacy services / packages / add-ons | Vendor | Retained for booking compatibility; HTTP create routes removed. |
| Carish platform packages | Platform admin | Separate from provider offerings. Community sales use sales-control rows. |

## Item types (community-relevant)

| PK | SK | entityType | Purpose |
| --- | --- | --- | --- |
| `CAT#<categoryId>` | `META` | `CATEGORY` | Master category (GSI1 name uniqueness) |
| `OFFERING#<offeringId>` | `META` | `OFFERING` | Provider PACKAGE offering |
| `OFFERING#<offeringId>` | `LOOKUP` | `OFFERING_LOOKUP` | Lookup pointer |
| `SERVICE#<offeringOrServiceId>` | `COMMUNITY#<communityId>` | `OfferingCommunity` | Community assignment for a provider offering or legacy service |
| `PLATFORM_PACKAGE#<packageId>` | `META` | `PlatformPackage` | Carish package definition |
| `PLATFORM_PACKAGES` | `PACKAGE#<packageId>` | `PlatformPackageIndex` | Admin list index |
| `PLATFORM_PACKAGE#<packageId>` | `SALES#<communityId>` | `PlatformPackageSalesControl` | Per-community sales eligibility |
| `DISCOVERY#ALL` / `DISCOVERY#CATEGORY#…` | `SERVICE#…#BRANCH#…` | `SERVICE_DISCOVERY` | Marketplace projection (GSI2) |

## GSIs

| Index | Access pattern | Keys | Sparse? |
| --- | --- | --- | --- |
| GSI1 | Name uniqueness / search | `GSI1PK` = normalised name, `GSI1SK` = `TYPE#…` | No — categories, offerings, packages that declare names |
| GSI2 | Vendor catalog + discovery projections | `GSI2PK` = `VENDOR#…` or `DISCOVERY#…` | Discovery rows are separate items from vendor catalog rows |
| GSI3 | Community marketplace eligibility | `GSI3PK` = `COMMUNITY#<communityId>`, `GSI3SK` = `SERVICE#<categoryId>#<id>` or `PLATFORM_PACKAGE#<categoryId>#<packageId>` | **Yes** — attributes present only while eligible |

### Why a GSI may look empty

- **GSI1 with categories only**: expected if you open the index without filtering; categories always write GSI1. Offerings write GSI1 too under their normalised names.
- **GSI2 empty for a community browse**: GSI2 is not the community index. Vendor catalog uses `VENDOR#<vendorId>`; marketplace projections use `DISCOVERY#ALL` / `DISCOVERY#CATEGORY#…`.
- **GSI3 empty**: intentional until a provider offering is **published**, community mapping is **active + approved**, and `serviceActive` is true — or until a platform package has **enabled** sales-control for that community. Creating/publishing a package alone does **not** write GSI3.

## Community write → GSI3 rules

### Provider offerings

1. `POST /offerings` (optional `communityIds`) or `POST /offerings/{id}/communities?vendorId=`
2. Mapping row: `PK=SERVICE#<offeringId>`, `SK=COMMUNITY#<communityId>`
3. `GSI3PK` / `GSI3SK` set only when `status=active` AND `serviceActive=true` AND `approvalStatus=approved`
4. Publishing/pausing/archiving an offering calls `syncServiceActive` so GSI3 membership tracks `active`
5. `COMMUNITY_OFFERING_AUTO_APPROVE=true` (dev) auto-approves new mappings; stg/prd require admin `PUT …/approval`

### Carish platform packages

1. Admin creates/publishes via `/admin/packages`
2. Admin enables sales: `PUT /admin/packages/{packageId}/sales-controls/{communityId}` with `enabled=true`
3. Sales row: `PK=PLATFORM_PACKAGE#<packageId>`, `SK=SALES#<communityId>`
4. When enabled, `GSI3PK=COMMUNITY#…`, `GSI3SK=PLATFORM_PACKAGE#<categoryId>#<packageId>`
5. Disabling omits GSI3 attributes (sparse remove via Put)

~N platform package META/index rows **without** `SALES#` children is expected until sales is opened per community.

## Customer reads

| API | Index / keys | Eligibility |
| --- | --- | --- |
| `GET /offerings?communityId=` | GSI3 `COMMUNITY#…` + `begins_with(SERVICE#…)` then load discovery rows | Mapping on GSI3 + discovery `active` + `vendorApproved` |
| `GET /packages?communityId=` | GSI3 `COMMUNITY#…` + `begins_with(PLATFORM_PACKAGE#…)` | Enabled current sales-control + published package revision |
| `GET /vendors/me/offerings` | GSI2 `VENDOR#…` / `OFFERING#` | Vendor visibility only — **not** community marketplace |

## API ↔ storage (summary)

| API / use case | Operation | Keys / index |
| --- | --- | --- |
| Create provider offering | TransactWrite | `OFFERING#` + lookup + optional community mappings |
| Assign communities | Put | `SERVICE#<id>` / `COMMUNITY#…` (+ sparse GSI3) |
| Approve community mapping | Put | Same mapping; may add/remove GSI3 |
| Publish/pause offering | Put + sync mappings | Updates `serviceActive` → GSI3 |
| Enable platform package sales | Put | `SALES#` + sparse GSI3 |
| Customer offerings | Query GSI3 | `SERVICE#` SK prefix only |
| Customer platform packages | Query GSI3 | `PLATFORM_PACKAGE#` SK prefix only |

## Data repair (operator)

Do **not** delete table data. For existing published offerings whose community mappings still have `serviceActive=false` (pre-fix):

1. Redeploy this service.
2. Invoke `backfill-offering-communities` for each vendor (`dryRun=true` first). The backfill now also walks modern `OFFERING` rows and rewrites stale `serviceActive` / GSI3 membership.
3. For Carish packages missing community sales, call `PUT /admin/packages/{id}/sales-controls/{communityId}` with fulfilment vendors and holding capacity commitments — there is no automatic sales enablement on publish.
4. In stg/prd, approve pending offering-community mappings via `PUT /offerings/{id}/communities/{communityId}/approval`.
