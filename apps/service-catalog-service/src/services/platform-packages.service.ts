import {
  BaseError,
  ConditionalWriteConflictError,
  ConflictError,
  EntityIdGenerator,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';
import { ENTITLEMENT_POLICY, type ServiceRecurrence } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';

import { env } from '../configs/env.config';
import {
  CategoriesRepository,
  getCategoriesRepository,
} from '../repositories/categories.repository';
import {
  getPlatformPackagesRepository,
  PlatformPackageIncludedService,
  PlatformPackageRecord,
  PlatformPackagesRepository,
  PlatformPackageSalesControl,
  PlatformPackageSalesControlRevision,
} from '../repositories/platform-packages.repository';
import { assertFixedCountsFit, assertNoEntitlementConflict, assertPackageRecurrence, entitlementRange, withDerivedEntitlement } from '../domain/package-recurrence';
import {
  awaitingSupply,
  businessDay,
  evaluateReadiness,
  longestVisitMinutes,
  OPERATIONAL_READINESS,
  purchasableOn,
  SERVICE_DAYS,
  type SalesControlSupply,
  servedVisitWindows,
  windowFitsVisit,
} from '../domain/sales-supply';
import {
  CommunityDirectorySource,
  getCommunityDirectorySource,
} from '../integrations/community-directory';
import {
  type CapacityCommitmentFact,
  VendorCapacityCommitmentSource,
  getVendorCapacityCommitmentSource,
} from '../integrations/vendor-capacity-commitments';
import {
  VendorCoverageSource,
  getVendorCoverageSource,
} from '../integrations/vendor-coverage';
import {
  approvalActor,
  assertCatalogAdmin,
} from '../utils/helpers/catalog-admin';
import {
  PlatformPackagePatch,
  SalesControlInput,
  validatePlatformPackage,
  validatePlatformPackagePatch,
  validateSalesControl,
} from '../schemas/platform-packages.schema';
import { CatalogKeyBuilder } from '../utils/constants/catalog-key-builder';
import {
  type AvailabilityQuery,
  type CustomerPackageAvailabilityView,
  getPackageAvailabilityAdvisor,
  PackageAvailabilityAdvisor,
} from './package-availability-advisor';

const salesLogger = createLogger({ service: 'platform-packages', redactPII: true });
const SALES_PACKAGE_CAP = 200;

const transitions: Record<
  PlatformPackageRecord['status'],
  readonly PlatformPackageRecord['status'][]
> = {
  draft: ['published', 'archived'],
  published: ['paused', 'archived', 'draft'],
  paused: ['published', 'archived', 'draft'],
  archived: [],
};

export class PlatformPackagesService {
  constructor(
    private readonly packages: PlatformPackagesRepository = getPlatformPackagesRepository(),
    private readonly categories: CategoriesRepository = getCategoriesRepository(),
    private readonly directory: CommunityDirectorySource = getCommunityDirectorySource(),
    private readonly coverage: VendorCoverageSource = getVendorCoverageSource(),
    private readonly commitments: VendorCapacityCommitmentSource = getVendorCapacityCommitmentSource(),
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly availability: PackageAvailabilityAdvisor = getPackageAvailabilityAdvisor(),
  ) {}

  async listAdmin(request: LambdaRequest) {
    assertCatalogAdmin(request);
    const query = { ...(request.query ?? {}), ...(request.params ?? {}) };
    const limit = query.limit === undefined ? 25 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new ConflictError('limit must be between 1 and 100');
    const status = typeof query.status === 'string' ? query.status : undefined;
    const categoryId =
      typeof query.categoryId === 'string' ? query.categoryId : undefined;
    const token =
      typeof query.nextToken === 'string'
        ? decodeToken(query.nextToken)
        : undefined;
    const page = await this.packages.list({
      categoryId,
      status,
      limit,
      lastEvaluatedKey: token,
    });
    let items = page.items;
    if (typeof query.search === 'string' && query.search.trim()) {
      const needle = query.search.trim().toLowerCase();
      items = items.filter((row) =>
        `${row.name} ${row.description ?? ''}`.toLowerCase().includes(needle),
      );
    }
    const billingPeriod =
      typeof query.billingPeriod === 'string'
        ? query.billingPeriod
        : typeof query.cadence === 'string'
          ? query.cadence
          : undefined;
    if (billingPeriod)
      items = items.filter(
        (row) =>
          (row.billingPeriod ??
            (row as { billingCadence?: string }).billingCadence) ===
          billingPeriod,
      );
    items.sort((a, b) =>
      Number(
        query.sort === 'name'
          ? a.name.localeCompare(b.name)
          : a.displayOrder - b.displayOrder,
      ),
    );
    return {
      items: items.map(toResponse),
      total: items.length,
      ...(page.lastEvaluatedKey
        ? {
            nextToken: Buffer.from(
              JSON.stringify(page.lastEvaluatedKey),
            ).toString('base64url'),
          }
        : {}),
    };
  }

  async create(request: LambdaRequest) {
    assertCatalogAdmin(request);
    const body = validatePlatformPackage(request);
    const includedServices = resolveEntitlements(body.includedServices, body.billingPeriod);
    assertPackageRecurrence({ ...body, includedServices });
    await this.assertCategories(body);
    const actor = approvalActor(request);
    const now = this.now();
    const packageId = EntityIdGenerator.PackageId();
    const record: PlatformPackageRecord = {
      PK: `PLATFORM_PACKAGE#${packageId}`,
      SK: 'META',
      entityType: 'PlatformPackage',
      packageId,
      name: body.name,
      ...(body.description === undefined ? {} : { description: body.description }),
      categoryId: body.categoryId,
      billingPeriod: body.billingPeriod,
      currency: body.currency,
      displayOrder: body.displayOrder,
      status: body.status,
      includedServices,
      vehiclePricing: body.vehiclePricing,
      ...(body.visitWindows === undefined ? {} : { visitWindows: body.visitWindows }),
      ...(body.effectiveFrom ? { effectiveFrom: body.effectiveFrom } : {}),
      ...(body.effectiveUntil ? { effectiveUntil: body.effectiveUntil } : {}),
      ...(body.autoRenewSupported === undefined ? {} : { autoRenewSupported: body.autoRenewSupported }),
      version: 1,
      createdAt: now,
      createdBy: actor,
      updatedAt: now,
      updatedBy: actor,
    };
    await this.packages.create(record);
    return toResponse(record);
  }

  async get(request: LambdaRequest) {
    assertCatalogAdmin(request);
    const record = await this.requirePackage(id(request, 'packageId'));
    const historyCommunityId = text(
      { ...(request.query ?? {}), ...(request.params ?? {}) }.salesHistoryCommunityId,
    );
    const [history, salesControls, salesControlHistory] = await Promise.all([
      this.packages.listRevisions(record.packageId),
      this.packages.listSalesControls(record.packageId),
      historyCommunityId
        ? this.packages.listSalesControlHistory(record.packageId, historyCommunityId)
        : undefined,
    ]);
    const published = history.find((row) => row.version === record.publishedVersion) ?? null;
    const now = this.now();
    return {
      ...toResponse(record),
      history: history.sort((a, b) => b.version - a.version).map(toResponse),
      salesControls: salesControls.map((control) => ({
        ...toSalesResponse(control),
        operationalReadiness: readinessOf(published, control, now),
      })),
      ...(salesControlHistory
        ? { salesControlHistory: salesControlHistory.map(toSalesResponse) }
        : {}),
    };
  }

  async patch(request: LambdaRequest) {
    assertCatalogAdmin(request);
    const packageId = id(request, 'packageId');
    const patch = validatePlatformPackagePatch(request);
    const current = await this.requirePackage(packageId);
    if (current.status === 'archived')
      throw new ConflictError('Archived packages cannot be edited');
    if (patch.expectedVersion !== current.version)
      throw new ConflictError('Package version conflict. Refresh and retry.');
    // if (
    //   patch.status !== undefined &&
    //   patch.status !== 'draft' &&
    //   patch.status !== current.status
    // )
    //   throw new ConflictError(
    //     'Use publish, pause, resume, or archive to change package status',
    //   );
    await this.assertCategories(patch);
    const next = this.merge(current, patch, approvalActor(request));
    assertPackageRecurrence(next);
    await this.save(next, current.version);
    return toResponse(next);
  }

  async transition(
    request: LambdaRequest,
    target: PlatformPackageRecord['status'],
  ) {
    assertCatalogAdmin(request);
    const packageId = id(request, 'packageId');
    const expectedVersion = expected(request);
    const current = await this.requirePackage(packageId);
    if (current.version !== expectedVersion)
      throw new ConflictError('Package version conflict. Refresh and retry.');
    if (!transitions[current.status].includes(target))
      throw new ConflictError(
        `Cannot transition package from ${current.status} to ${target}`,
      );
    if (target === 'published') await this.assertPublishable(current);
    const now = this.now();
    const actor = approvalActor(request);
    const visitWindows =
      target === 'published' && current.visitWindows
        ? current.visitWindows.map((window) => ({
            ...window,
            timezone: window.timezone?.trim() || 'Asia/Kolkata',
          }))
        : current.visitWindows;
    const next: PlatformPackageRecord = {
      ...current,
      ...(visitWindows === undefined ? {} : { visitWindows }),
      status: target,
      version: current.version + 1,
      ...(target === 'published'
        ? { publishedVersion: current.version + 1 }
        : {}),
      updatedAt: now,
      updatedBy: actor,
    };
    await this.save(next, current.version);
    return toResponse(next);
  }

  async updateSalesControl(request: LambdaRequest) {
    assertCatalogAdmin(request);
    const packageId = id(request, 'packageId');
    const communityId = id(request, 'communityId');
    const input = validateSalesControl(request);
    const packageRow = await this.requirePackage(packageId);
    const actor = approvalActor(request);
    const current = await this.packages.getSalesControl(packageId, communityId);
    if (current && input.expectedVersion !== current.version)
      throw salesVersionConflict();
    if (!current && input.expectedVersion !== undefined)
      throw salesVersionConflict();
    const published = await this.publishedRevision(packageRow);
    const supply = input.enabled
      ? await this.assertSalesPrerequisites(packageId, communityId, input, published)
      : retainedSupply(current, input.capacityCommitmentIds);
    const now = this.now();
    const vendorId = input.fulfilmentVendorIds[0] as string | undefined;
    const closing = current?.enabled === true && !input.enabled;
    const sales: PlatformPackageSalesControl = {
      PK: packageRow.PK,
      SK: CatalogKeyBuilder.platformPackageSalesSk(communityId),
      entityType: 'PlatformPackageSalesControl',
      packageId,
      categoryId: packageRow.categoryId,
      communityId,
      enabled: input.enabled,
      reason: input.reason,
      ...(vendorId ? { vendorId } : {}),
      fulfilmentVendorIds: input.fulfilmentVendorIds,
      capacityCommitmentIds: input.capacityCommitmentIds,
      ...(supply ? { supply } : {}),
      ...(closing
        ? { closedAt: now, closedBy: actor }
        : !input.enabled && current?.closedAt
          ? { closedAt: current.closedAt, ...(current.closedBy ? { closedBy: current.closedBy } : {}) }
          : {}),
      ...(input.effectiveFrom ? { effectiveFrom: input.effectiveFrom } : {}),
      ...(input.effectiveUntil ? { effectiveUntil: input.effectiveUntil } : {}),
      version: (current?.version ?? 0) + 1,
      createdAt: current?.createdAt ?? now,
      createdBy: current?.createdBy ?? actor,
      updatedAt: now,
      updatedBy: actor,
      // Customer index only holds rows that can sell; one awaiting supply stays out of it.
      ...(input.enabled && input.capacityCommitmentIds.length > 0
        ? {
            GSI3PK: CatalogKeyBuilder.communityGsi3Pk(communityId),
            GSI3SK: CatalogKeyBuilder.platformPackageCommunityGsi3Sk(
              packageRow.categoryId,
              packageId,
            ),
          }
        : {}),
    };
    try {
      await this.packages.saveSalesControl(sales, current?.version);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) throw salesVersionConflict();
      throw error;
    }
    salesLogger.info({
      event: closing ? 'sales_control_closed' : 'sales_control_saved',
      correlationId: (request.context as { correlationId?: string } | undefined)?.correlationId,
      packageId,
      communityId,
      enabled: sales.enabled,
      salesControlVersion: sales.version,
      linkedCommitments: sales.capacityCommitmentIds.length,
    });
    return {
      ...toSalesResponse(sales),
      operationalReadiness: readinessOf(published, sales, now),
    };
  }

  /** Revision customers buy: the published one, which may be older than the open draft. */
  private async publishedRevision(record: PlatformPackageRecord) {
    if (!record.publishedVersion) return null;
    if (record.status === 'published' && record.version === record.publishedVersion) return record;
    return this.packages.getRevision(record.packageId, record.publishedVersion);
  }

  /**
   * GET /admin/sales-controls.
   * Reads stored sales-control rows. It does not change packages, vendor capabilities, or community approval.
   */
  async listSalesControls(request: LambdaRequest) {
    const started = Date.now();
    assertCatalogAdmin(request);
    const query = { ...(request.query ?? {}), ...(request.params ?? {}) };
    const limit = query.limit === undefined ? 25 : Number(query.limit);
    const offset = query.offset === undefined ? 0 : Number(query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ValidationError('limit must be an integer from 1 to 100');
    }
    if (!Number.isInteger(offset) || offset < 0) throw new ValidationError('offset must be a non-negative integer');
    const packageId = text(query.packageId);
    const communityId = text(query.communityId);
    const status = text(query.status);
    if (status && !SALES_STATUS_FILTERS.has(status)) {
      throw new ValidationError('status must be open, held, scheduled, expired, enabled, or disabled');
    }
    const packages = packageId
      ? [await this.requirePackage(packageId)]
      : await this.packages.listAllIndex();
    if (packages.length > SALES_PACKAGE_CAP) {
      throw new ConflictError('Too many packages to list every sales control. Pass packageId.');
    }
    const controls = (
      await Promise.all(packages.map(async (row) => {
        const rows = await this.packages.listSalesControls(row.packageId);
        return rows.map((control) => ({ control, package: row }));
      }))
    ).flat();
    const now = this.now();
    const filtered = controls
      .filter((row) => !communityId || row.control.communityId === communityId)
      .filter((row) => !status || matchesSalesStatus(row.control, status, now))
      .sort((left, right) => {
        const byTime = right.control.updatedAt.localeCompare(left.control.updatedAt);
        if (byTime !== 0) return byTime;
        return `${left.control.packageId}:${left.control.communityId}`.localeCompare(
          `${right.control.packageId}:${right.control.communityId}`,
        );
      });
    const page = filtered.slice(offset, offset + limit);
    const hasMore = offset + page.length < filtered.length;
    const publishedById = new Map(
      await Promise.all(
        [...new Map(page.map((row) => [row.package.packageId, row.package])).values()].map(
          async (row) => [row.packageId, await this.publishedRevision(row)] as const,
        ),
      ),
    );
    salesLogger.info({
      event: 'admin_sales_controls_listed',
      correlationId: (request.context as { correlationId?: string } | undefined)?.correlationId,
      service: 'service-catalog-service',
      operation: 'GET /admin/sales-controls',
      outcome: 'success',
      durationMs: Date.now() - started,
      count: page.length,
      total: filtered.length,
      packageId,
      communityId,
    });
    return {
      items: page.map((row) => ({
        ...toSalesResponse(row.control),
        packageName: row.package.name,
        eligibility: salesEligibility(row.control, now),
        operationalReadiness: readinessOf(
          publishedById.get(row.control.packageId) ?? null,
          row.control,
          now,
        ),
      })),
      total: filtered.length,
      pagination: {
        limit,
        offset,
        nextOffset: hasMore ? offset + page.length : null,
        hasMore,
        totalAvailability: 'complete' as const,
        totalReason: 'total is the filtered sales-control population, not the page length.',
      },
    };
  }

  /** Customer-facing discovery. Reads only published packages with an enabled, current sales control. */
  async discover(request: LambdaRequest) {
    const query = { ...(request.query ?? {}), ...(request.params ?? {}) };
    const communityId =
      typeof query.communityId === 'string' ? query.communityId.trim() : '';
    if (!communityId) throw new NotFoundError('communityId is required');
    const categoryId =
      typeof query.categoryId === 'string'
        ? query.categoryId.trim()
        : undefined;
    const availabilityQuery = parseAvailabilityQuery(request, query, communityId, this.now());
    const controls = await this.packages.listEnabledForCommunity(
      communityId,
      categoryId,
    );
    const now = this.now();
    const wantsComingSoon = parseIncludeComingSoon(query);
    const [rows, upcoming] = await Promise.all([
      Promise.all(controls.filter((item) => effective(item, now)).map((control) => this.offeredPackage(control))),
      wantsComingSoon ? this.comingSoon(controls, now) : undefined,
    ]);
    const listed = rows.filter((row): row is NonNullable<typeof row> => row !== null && purchasableOn(row.published, now));
    const availability = await this.availability.annotate(
      availabilityQuery,
      listed.map((row) => ({ packageId: row.package.packageId, packageRevision: row.packageRevision, revision: row.package, control: row.control })),
    );
    const items = listed.map((row) => ({
      ...toCustomerResponse(row.package),
      ...customerVendorFields(row.vendorId, row.fulfilmentVendorIds),
      ...withAvailability(availability, row.package.packageId),
    }));
    return { items, total: items.length, ...(upcoming ? { comingSoon: upcoming } : {}) };
  }

  /**
   * Packages whose sales are decided and supplied but have not started. Kept apart from `items`
   * so a client that does not ask for them can never show one as buyable; the detail read and
   * checkout keep refusing them until sales open.
   */
  private async comingSoon(controls: readonly PlatformPackageSalesControl[], now: string) {
    const rows = await Promise.all(controls.map(async (control) => {
      const row = await this.offeredPackage(control);
      const opensAt = row && salesOpenAt(control, row.published, now);
      return row && opensAt ? { row, opensAt } : null;
    }));
    return rows
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort((a, b) => a.opensAt.localeCompare(b.opensAt) || a.row.package.displayOrder - b.row.package.displayOrder)
      .map(({ row, opensAt }) => ({
        ...toCustomerResponse(row.package),
        ...customerVendorFields(row.vendorId, row.fulfilmentVendorIds),
        salesStatus: 'comingSoon' as const,
        purchasable: false as const,
        salesOpenAt: opensAt,
        salesOpenOn: businessDay(opensAt),
      }));
  }

  /** The published package a sales control offers, whatever its sale dates. Null when it could not be sold. */
  private async offeredPackage(control: PlatformPackageSalesControl) {
    const vendorId = salesVendorId(control);
    if (!vendorId || awaitingSupply(control)) return null;
    const current = await this.packages.getPackage(control.packageId);
    if (!current || current.status === 'archived' || current.status === 'paused' || !current.publishedVersion)
      return null;
    const published = await this.packages.getRevision(current.packageId, current.publishedVersion);
    if (!published || published.status !== 'published') return null;
    const offered = withServedWindows(published, control);
    if (!offered) return null;
    return {
      package: offered,
      published,
      packageRevision: current.publishedVersion,
      control,
      vendorId,
      fulfilmentVendorIds: control.fulfilmentVendorIds,
    };
  }

  /** Customer purchase read; community is required so sales-control is enforced again at checkout. */
  async getCustomerPackage(request: LambdaRequest) {
    const packageId = id(request, 'packageId');
    const query = { ...(request.query ?? {}), ...(request.params ?? {}) };
    const communityId =
      typeof query.communityId === 'string' ? query.communityId.trim() : '';
    if (!communityId) throw new NotFoundError('communityId is required');
    const availabilityQuery = parseAvailabilityQuery(request, query, communityId, this.now());
    const [current, control] = await Promise.all([
      this.requirePackage(packageId),
      this.packages.getSalesControl(packageId, communityId),
    ]);
    if (
      !control ||
      !effective(control, this.now()) ||
      current.status === 'paused' ||
      current.status === 'archived' ||
      !current.publishedVersion
    )
      throw new NotFoundError(`Package not available: ${packageId}`);
    const published = await this.packages.getRevision(
      packageId,
      current.publishedVersion,
    );
    if (!published || published.status !== 'published' || !purchasableOn(published, this.now()))
      throw new NotFoundError(`Package not available: ${packageId}`);
    const vendorId = salesVendorId(control);
    const offered = withServedWindows(published, control);
    if (!vendorId || awaitingSupply(control) || !offered)
      throw new NotFoundError(`Package not available: ${packageId}`);
    const availability = await this.availability.annotate(availabilityQuery, [
      { packageId, packageRevision: current.publishedVersion, revision: offered, control },
    ]);
    return {
      ...toCustomerResponse(offered),
      ...customerVendorFields(vendorId, control.fulfilmentVendorIds),
      ...withAvailability(availability, packageId),
    };
  }

  private async assertCategories(body: {
    categoryId?: string;
    includedServices?: ReadonlyArray<{ categoryId: string }>;
  }) {
    const ids = new Set<string>();
    if (body.categoryId) ids.add(body.categoryId);
    for (const item of body.includedServices ?? []) ids.add(item.categoryId);
    for (const categoryId of ids) {
      const category = await this.categories.findById(categoryId);
      if (!category)
        throw new NotFoundError(`Category not found: ${categoryId}`);
      if (!category.active)
        throw new ConflictError(`Category is not active: ${categoryId}`);
    }
  }
  private async assertPublishable(record: PlatformPackageRecord) {
    await this.assertCategories(record);
    assertPackageRecurrence(record);
    if (!record.includedServices.length || !record.vehiclePricing.length) {
      throw new ConflictError('Package is incomplete and cannot be published');
    }
    if (!record.visitWindows?.length) {
      throw new ConflictError(
        'Published packages require visitWindows with preferredDays',
      );
    }
    for (const window of record.visitWindows) {
      if (!window.preferredDays?.length) {
        throw new ConflictError(
          `visitWindow ${window.visitWindowId} requires preferredDays before publish`,
        );
      }
      const visitMinutes = longestVisitMinutes(record.includedServices);
      if (!windowFitsVisit(window, visitMinutes)) {
        throw new ConflictError(
          `visitWindow ${window.visitWindowId} is shorter than the longest visit (${visitMinutes} minutes)`,
        );
      }
    }
    assertFixedCountsFit(record);
  }
  /**
   * Opening checkout requires an active community, approved vendor coverage, and
   * linked commitments that still hold supply for this community. Proposal accept
   * alone never enables sales; this gate is the only write path that opens them.
   *
   * With no linked commitment the operator records the commercial decision only:
   * the control is saved but stays out of discovery and checkout. Returns the
   * linked supply facts to store on the control.
   */
  private async assertSalesPrerequisites(
    packageId: string,
    communityId: string,
    input: SalesControlInput,
    published: Pick<PlatformPackageRecord, 'includedServices' | 'visitWindows'> | null,
  ): Promise<SalesControlSupply[] | undefined> {
    const active = await this.directory.activeCommunityIds([communityId]);
    if (!active.includes(communityId))
      throw salesPrerequisiteFailed(`Community is not active: ${communityId}`);
    const fulfilmentVendors = new Set(input.fulfilmentVendorIds);
    for (const vendorId of fulfilmentVendors) {
      const communities = await this.coverage.activeCommunityIds(vendorId);
      if (!communities.includes(communityId))
        throw salesPrerequisiteFailed(
          `Vendor ${vendorId} has no approved community coverage`,
        );
    }
    if (input.capacityCommitmentIds.length === 0) return undefined;
    const facts = await this.commitments.lookup(input.capacityCommitmentIds);
    const byId = new Map(facts.map((fact) => [fact.commitmentId, fact]));
    for (const commitmentId of input.capacityCommitmentIds) {
      const fact = byId.get(commitmentId);
      if (!fact) {
        throw salesPrerequisiteFailed(
          `Capacity commitment not found: ${commitmentId}`,
        );
      }
      if (!fact.holdsCapacity) {
        throw salesPrerequisiteFailed(
          `Capacity commitment ${commitmentId} is ${fact.status} and cannot open sales`,
        );
      }
      if (fact.communityId !== communityId) {
        throw salesPrerequisiteFailed(
          `Capacity commitment ${commitmentId} covers community ${fact.communityId}, not ${communityId}`,
        );
      }
      if (!fulfilmentVendors.has(fact.vendorId)) {
        throw salesPrerequisiteFailed(
          `Capacity commitment ${commitmentId} belongs to vendor ${fact.vendorId}, which is not in fulfilmentVendorIds`,
        );
      }
      const scopedOfferingId = fact.scope.offeringId?.trim();
      if (!scopedOfferingId) {
        throw salesPrerequisiteFailed(
          `Capacity commitment ${commitmentId} is missing offeringId and cannot open sales until migrated`,
        );
      }
      if (scopedOfferingId !== packageId) {
        throw salesPrerequisiteFailed(
          `Capacity commitment ${commitmentId} is scoped to package ${scopedOfferingId}, not ${packageId}`,
        );
      }
      const today = businessDay(this.now());
      if (fact.window.endDate < today) {
        throw salesPrerequisiteFailed(
          `Capacity commitment ${commitmentId} ended on ${fact.window.endDate} and cannot open sales`,
        );
      }
    }
    const linkedVendors = new Set(facts.map((fact) => fact.vendorId));
    for (const vendorId of fulfilmentVendors) {
      if (!linkedVendors.has(vendorId)) {
        throw salesPrerequisiteFailed(
          `Fulfilment vendor ${vendorId} has no linked capacity commitment for this sales control`,
        );
      }
    }
    const supply = facts.map(toSupply);
    assertSupplyMatchesPackage(published, supply, businessDay(this.now()));
    return supply;
  }
  private merge(
    current: PlatformPackageRecord,
    patch: PlatformPackagePatch,
    actor: string,
  ): PlatformPackageRecord {
    const {
      expectedVersion: _expected,
      status: _status,
      effectiveFrom,
      effectiveUntil,
      includedServices,
      ...changes
    } = patch;
    const { effectiveFrom: currentFrom, effectiveUntil: currentUntil, ...rest } = current;
    // null clears a bound; undefined keeps it.
    const from = effectiveFrom === undefined ? currentFrom : effectiveFrom;
    const until = effectiveUntil === undefined ? currentUntil : effectiveUntil;
    if (from && until && until < from)
      throw new ValidationError('effectiveUntil must not be before effectiveFrom');
    const billingPeriod = changes.billingPeriod ?? current.billingPeriod;
    return {
      ...rest,
      ...changes,
      // A new billing period changes how many visits an unchanged rule guarantees.
      includedServices: includedServices
        ? resolveEntitlements(includedServices, billingPeriod)
        : current.includedServices.map((service) => withDerivedEntitlement(service, billingPeriod)),
      ...(from ? { effectiveFrom: from } : {}),
      ...(until ? { effectiveUntil: until } : {}),
      status:
        current.status === 'published' || current.status === 'paused'
          ? 'draft'
          : current.status,
      version: current.version + 1,
      updatedAt: this.now(),
      updatedBy: actor,
    };
  }
  private async save(record: PlatformPackageRecord, version: number) {
    try {
      await this.packages.save(record, version);
    } catch (error) {
      throw new ConflictError(
        'Package was modified concurrently. Refresh and retry.',
      );
    }
  }
  private async requirePackage(packageId: string) {
    const record = await this.packages.getPackage(packageId);
    if (!record) throw new NotFoundError(`Package not found: ${packageId}`);
    return record;
  }
}

function id(request: LambdaRequest, name: string) {
  const value = request.pathParameters?.[name] ?? request.params?.[name];
  if (typeof value !== 'string' || !value.trim())
    throw new NotFoundError(`${name} is required`);
  return value.trim();
}
function expected(request: LambdaRequest) {
  const value = (request.body as { expectedVersion?: unknown } | undefined)
    ?.expectedVersion;
  if (!Number.isInteger(value) || (value as number) < 1)
    throw new ConflictError('expectedVersion is required');
  return value as number;
}
function decodeToken(token: string) {
  try {
    return JSON.parse(
      Buffer.from(token, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
  } catch {
    throw new ConflictError('nextToken is invalid');
  }
}
const SALES_STATUS_FILTERS = new Set(['open', 'held', 'scheduled', 'expired', 'enabled', 'disabled']);

export function salesEligibility(
  control: Pick<PlatformPackageSalesControl, 'enabled' | 'effectiveFrom' | 'effectiveUntil'>,
  now: string,
): 'open' | 'held' | 'scheduled' | 'expired' {
  if (!control.enabled) return 'held';
  if (control.effectiveFrom && control.effectiveFrom > now) return 'scheduled';
  if (control.effectiveUntil && control.effectiveUntil <= now) return 'expired';
  return 'open';
}

function matchesSalesStatus(
  control: PlatformPackageSalesControl,
  status: string,
  now: string,
): boolean {
  if (status === 'enabled') return control.enabled;
  if (status === 'disabled') return !control.enabled;
  return salesEligibility(control, now) === status;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function effective(
  control: Pick<PlatformPackageSalesControl, 'enabled' | 'effectiveFrom' | 'effectiveUntil'>,
  now: string,
) {
  return (
    control.enabled &&
    (!control.effectiveFrom || control.effectiveFrom <= now) &&
    (!control.effectiveUntil || control.effectiveUntil > now)
  );
}

function parseIncludeComingSoon(query: Record<string, unknown>): boolean {
  const value = text(query.includeComingSoon);
  if (value !== undefined && value !== 'true' && value !== 'false') {
    throw new ValidationError('includeComingSoon must be true or false');
  }
  return value === 'true';
}

/**
 * When a package that is not on sale yet goes on sale: the later of the community start and the
 * package start. Undefined when it is already on sale, or when sales end before they would start.
 */
function salesOpenAt(
  control: Pick<PlatformPackageSalesControl, 'enabled' | 'effectiveFrom' | 'effectiveUntil'>,
  revision: Pick<PlatformPackageRecord, 'effectiveFrom' | 'effectiveUntil'>,
  now: string,
): string | undefined {
  const starts = [
    control.effectiveFrom,
    // Package dates are civil days in the business timezone (Asia/Kolkata).
    revision.effectiveFrom && `${revision.effectiveFrom}T00:00:00+05:30`,
  ].flatMap((value) => (value ? [new Date(value).toISOString()] : []));
  const opensAt = starts.sort().at(-1);
  if (!opensAt || opensAt <= now) return undefined;
  return effective(control, opensAt) && purchasableOn(revision, opensAt) ? opensAt : undefined;
}

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Bounds distinct projections a caller can create. Same setting as Availability. */
export function maxFutureStartDays(raw: string = env.CAPACITY_MAX_FUTURE_START_DAYS): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 92 ? value : 7;
}

/**
 * Optional discovery inputs for advisory availability. Durations and counts
 * never come from the caller; startDate is limited to the bookable window.
 */
function parseAvailabilityQuery(
  request: LambdaRequest,
  query: Record<string, unknown>,
  communityId: string,
  now: string,
): AvailabilityQuery {
  const vehicleType = text(query.vehicleType);
  const startDate = text(query.startDate);
  if (startDate) {
    const today = businessDay(now);
    const latest = businessDay(new Date(Date.parse(now) + maxFutureStartDays() * 86_400_000).toISOString());
    if (!CIVIL_DATE.test(startDate) || startDate < today || startDate > latest) {
      throw new ValidationError(`startDate must be a YYYY-MM-DD date from ${today} to ${latest}`);
    }
  }
  const autoRenew = text(query.autoRenew);
  if (autoRenew !== undefined && autoRenew !== 'true' && autoRenew !== 'false') {
    throw new ValidationError('autoRenew must be true or false');
  }
  const correlationId = (request.context as { correlationId?: string } | undefined)?.correlationId;
  return {
    communityId,
    ...(vehicleType ? { vehicleType } : {}),
    ...(startDate ? { startDate } : {}),
    autoRenew: autoRenew !== 'false',
    ...(correlationId ? { correlationId } : {}),
  };
}

/** Drops windows no linked commitment can serve and narrows days to served ones. Null when none is left. */
function withServedWindows<T extends Pick<PlatformPackageRecord, 'includedServices' | 'visitWindows'>>(
  revision: T,
  control: PlatformPackageSalesControl,
): T | null {
  if (!revision.visitWindows?.length) return revision;
  const visitWindows = servedVisitWindows(
    { includedServices: revision.includedServices, visitWindows: revision.visitWindows },
    control.supply,
  );
  return visitWindows?.length ? { ...revision, visitWindows } : null;
}

function toSupply(fact: CapacityCommitmentFact): SalesControlSupply {
  return {
    commitmentId: fact.commitmentId,
    vendorId: fact.vendorId,
    startDate: fact.window.startDate,
    endDate: fact.window.endDate,
    ...(fact.window.daysOfWeek ? { daysOfWeek: fact.window.daysOfWeek } : {}),
    ...(fact.window.dailyWindow ? { dailyWindow: fact.window.dailyWindow } : {}),
  };
}

/** A held control keeps its supply facts only while the same commitments stay linked. */
function retainedSupply(
  current: PlatformPackageSalesControl | null,
  commitmentIds: readonly string[],
): SalesControlSupply[] | undefined {
  if (!current?.supply) return undefined;
  const linked = new Set(commitmentIds);
  const known = current.supply.filter((entry) => linked.has(entry.commitmentId));
  return known.length === linked.size && linked.size > 0 ? known : undefined;
}

function readinessOf(
  published: Pick<PlatformPackageRecord, 'includedServices' | 'visitWindows'> | null,
  control: PlatformPackageSalesControl,
  nowIso: string,
) {
  return {
    ...evaluateReadiness({
      published,
      commitmentIds: control.capacityCommitmentIds,
      supply: control.supply,
      today: businessDay(nowIso),
    }),
    evaluatedAt: control.updatedAt,
  };
}

/** Refuses to open sales when no visit window could ever be served by the linked commitments. */
function assertSupplyMatchesPackage(
  published: Pick<PlatformPackageRecord, 'includedServices' | 'visitWindows'> | null,
  supply: readonly SalesControlSupply[],
  today: string,
) {
  if (!published?.visitWindows?.length) return;
  const readiness = evaluateReadiness({ published, commitmentIds: supply.map((entry) => entry.commitmentId), supply, today });
  if (readiness.status === OPERATIONAL_READINESS.COMPATIBLE) return;
  const days = readiness.status === OPERATIONAL_READINESS.INCOMPATIBLE_SERVICE_DAYS;
  const served = supply
    .map((entry) => `${entry.commitmentId}: ${entry.daysOfWeek?.join(', ') ?? 'every day'}${entry.dailyWindow ? ` ${entry.dailyWindow.startTime}-${entry.dailyWindow.endTime}` : ''}`)
    .join('; ');
  const wanted = published.visitWindows
    .map((window) => `${window.visitWindowId}: ${window.preferredDays?.join(', ') ?? 'no days'}${window.startTime && window.endTime ? ` ${window.startTime}-${window.endTime}` : ''}`)
    .join('; ');
  throw salesPrerequisiteFailed(
    days
      ? 'Linked commitments do not serve any day this package offers'
      : 'Linked commitments do not serve the hours this package offers',
    [
      {
        code: days ? 'INCOMPATIBLE_SERVICE_DAYS' : 'INCOMPATIBLE_SERVICE_WINDOW',
        field: 'capacityCommitmentIds',
        message: `Package offers ${wanted}. Commitments serve ${served}.`,
      },
    ],
  );
}

function withAvailability(
  views: Map<string, CustomerPackageAvailabilityView> | undefined,
  packageId: string,
): { availability?: CustomerPackageAvailabilityView } {
  const view = views?.get(packageId);
  return view ? { availability: view } : {};
}

/** Primary fulfilment vendor on a sales-control GSI3 row (legacy rows may only have the array). */
function salesVendorId(
  control: Pick<PlatformPackageSalesControl, 'vendorId' | 'fulfilmentVendorIds'>,
): string | undefined {
  if (typeof control.vendorId === 'string' && control.vendorId.trim()) {
    return control.vendorId.trim();
  }
  const first = control.fulfilmentVendorIds?.[0];
  return typeof first === 'string' && first.trim() ? first.trim() : undefined;
}

function toResponse(
  row:
    | PlatformPackageRecord
    | (Omit<PlatformPackageRecord, 'entityType'> & { entityType: string }),
) {
  const stored = row as PlatformPackageRecord & {
    billingCadence?: PlatformPackageRecord['billingPeriod'];
    validityDays?: number;
    retailPricing?: Array<{
      vehicleType: string;
      priceMinor?: number;
      price?: number;
      durationMinutes?: number;
    }>;
    includedServices: Array<
      PlatformPackageRecord['includedServices'][number] & {
        name?: string;
        visitsPerCadence?: number;
        tags?: string[];
      }
    >;
  };
  const {
    PK: _pk,
    SK: _sk,
    entityType: _entity,
    billingCadence: _billingCadence,
    validityDays: _validityDays,
    retailPricing: _retailPricing,
    vehiclePricing: _vehiclePricing,
    includedServices: _includedServices,
    ...data
  } = stored;
  const priceRows = Array.isArray(stored.vehiclePricing)
    ? stored.vehiclePricing
    : Array.isArray(stored.retailPricing)
      ? stored.retailPricing
      : [];
  const vehiclePricing = priceRows.map((entry) => {
    const price = entry as {
      vehicleType?: string;
      price?: number;
      priceMinor?: number;
      durationMinutes?: number;
    };
    return {
      vehicleType: price.vehicleType ?? '',
      price: price.price ?? price.priceMinor ?? 0,
      ...(price.durationMinutes === undefined
        ? {}
        : { durationMinutes: price.durationMinutes }),
    };
  });
  const includedServices = stored.includedServices.map((entry) => {
    const item = entry as PlatformPackageRecord['includedServices'][number] & {
      visitsPerCadence?: number;
    };
    return {
      name: item.name ?? item.serviceKey,
      serviceKey: item.serviceKey,
      categoryId: item.categoryId,
      ...(item.description === undefined ? {} : { description: item.description }),
      visitsPerPeriod: item.visitsPerPeriod ?? item.visitsPerCadence ?? 0,
      durationMinutes: item.durationMinutes,
      requiredWorkers: item.requiredWorkers ?? 1,
      ...(item.recurrence ? { recurrence: item.recurrence } : {}),
    };
  });
  return {
    ...data,
    billingPeriod: stored.billingPeriod ?? stored.billingCadence,
    includedServices,
    vehiclePricing,
    /** Platform package prices are whole rupees, unlike vendor offerings (paise). */
    priceUnit: 'rupees' as const,
    recurrence: recurrenceView(includedServices, stored.billingPeriod ?? stored.billingCadence ?? '', stored.visitWindows),
  };
}

function resolveEntitlements(
  services: ReadonlyArray<Omit<PlatformPackageIncludedService, 'visitsPerPeriod'> & { visitsPerPeriod?: number }>,
  billingPeriod: string,
): PlatformPackageIncludedService[] {
  return services.map((service) => {
    assertNoEntitlementConflict(service, billingPeriod);
    return withDerivedEntitlement(service, billingPeriod);
  });
}

/** Package summary, derived and never stored. The per-service rule is on each included service. */
function recurrenceView(
  services: ReadonlyArray<{ serviceKey: string; visitsPerPeriod: number; recurrence?: ServiceRecurrence }>,
  billingPeriod: string,
  windows: PlatformPackageRecord['visitWindows'],
) {
  const days = new Set((windows ?? []).flatMap((window) => window.preferredDays ?? []));
  const policies = new Set(services.map((service) => service.recurrence?.entitlementPolicy ?? ENTITLEMENT_POLICY.FIXED_PER_BILLING_CYCLE));
  const ranges = services.map((service) => ({ serviceKey: service.serviceKey, ...entitlementRange(service, billingPeriod) }));
  const total = (field: 'min' | 'max') => ranges.reduce((sum, range) => sum + range[field], 0);
  return {
    entitlementPolicy: policies.size > 1 ? ('mixed' as const) : ([...policies][0] ?? ENTITLEMENT_POLICY.FIXED_PER_BILLING_CYCLE),
    visitsPerBillingCycle: total('min'),
    /** Only when the calendar decides the count: the price does not change with it. */
    ...(policies.has(ENTITLEMENT_POLICY.EVERY_OCCURRENCE)
      ? { maxVisitsPerBillingCycle: total('max'), visitsPerCycleByService: ranges }
      : {}),
    eligibleDays: SERVICE_DAYS.filter((day) => days.has(day)),
  };
}
/** Stale expectedVersion only; clients reload and retry on this code. */
function salesVersionConflict() {
  return new BaseError(
    'Sales-control version conflict. Refresh and retry.',
    409,
    'VERSION_CONFLICT',
    undefined,
    { retryable: false },
  );
}
/** Business-rule rejection; reloading does not help, the operator must change the input. */
function salesPrerequisiteFailed(message: string, details?: Array<{ code: string; field: string; message: string }>) {
  return new BaseError(message, 409, 'SALES_PREREQUISITE_FAILED', details, {
    retryable: false,
  });
}
function toSalesResponse(row: PlatformPackageSalesControl | PlatformPackageSalesControlRevision) {
  const {
    PK: _pk,
    SK: _sk,
    entityType: _entity,
    GSI3PK: _gsiPk,
    GSI3SK: _gsiSk,
    ...data
  } = row as PlatformPackageSalesControl;
  return data;
}
function toCustomerResponse(
  row:
    | PlatformPackageRecord
    | (Omit<PlatformPackageRecord, 'entityType'> & { entityType: string }),
) {
  const {
    createdBy: _createdBy,
    updatedBy: _updatedBy,
    ...data
  } = toResponse(row);
  return {
    ...data,
    packageVersion: row.publishedVersion ?? row.version,
    entitlements: data.includedServices,
  };
}

let service: PlatformPackagesService | undefined;
export function getPlatformPackagesService() {
  if (!service) service = new PlatformPackagesService();
  return service;
}

/** Deprecated customer fields; checkout resolves fulfilment server-side, so clients must not need them. */
function customerVendorFields(vendorId: string, fulfilmentVendorIds: readonly string[] | undefined) {
  if (env.CUSTOMER_PACKAGE_VENDOR_FIELDS === 'omit') return {};
  return { vendorId, fulfilmentVendorIds };
}
