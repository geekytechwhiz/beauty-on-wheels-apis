import type { GetPackageAvailabilityRequest, GetPackageAvailabilityResponse, PackageAvailabilityResult } from '@api-hub/event-platform';

import { parsePackageAvailabilityResponse, PackageAvailabilityUnavailableError } from '../integrations/package-availability';
import { AllocationRequirementsService, buildAllocationRequirements } from './allocation-requirements.service';
import {
  PACKAGE_AVAILABILITY_MODE,
  PackageAvailabilityAdvisor,
  resolvePackageAvailabilityMode,
  toCustomerAvailability,
  type PackageAvailabilityMode,
} from './package-availability-advisor';
import { PlatformPackagesService } from './platform-packages.service';

const NOW = '2027-01-04T03:00:00.000Z';

function revision(packageId: string, overrides: Record<string, unknown> = {}) {
  return {
    PK: `PLATFORM_PACKAGE#${packageId}`,
    SK: 'REVISION#0000000003',
    entityType: 'PlatformPackageRevision',
    packageId,
    name: `Package ${packageId}`,
    categoryId: 'cat-1',
    billingPeriod: 'monthly',
    currency: 'INR',
    displayOrder: 0,
    status: 'published',
    version: 3,
    publishedVersion: 3,
    includedServices: [{ name: 'Exterior wash', serviceKey: 'exterior', categoryId: 'cat-1', visitsPerPeriod: 4, durationMinutes: 45 }],
    vehiclePricing: [
      { vehicleType: 'SEDAN', price: 100000 },
      { vehicleType: 'SUV', price: 120000 },
    ],
    visitWindows: [
      { visitWindowId: 'morning', label: 'Morning', startTime: '06:00', endTime: '10:00', preferredDays: ['MON', 'WED'], timezone: 'Asia/Kolkata' },
      { visitWindowId: 'evening', label: 'Evening', startTime: '17:00', endTime: '20:00', preferredDays: ['TUE'], timezone: 'Asia/Kolkata' },
    ],
    createdAt: 'x',
    updatedAt: 'x',
    createdBy: 'admin-1',
    updatedBy: 'admin-1',
    ...overrides,
  };
}

function control(packageId: string, overrides: Record<string, unknown> = {}) {
  return {
    PK: `PLATFORM_PACKAGE#${packageId}`,
    SK: 'SALES#community-1',
    entityType: 'PlatformPackageSalesControl',
    packageId,
    categoryId: 'cat-1',
    communityId: 'community-1',
    enabled: true,
    vendorId: 'vendor-1',
    fulfilmentVendorIds: ['vendor-1'],
    capacityCommitmentIds: ['cmt-1'],
    version: 1,
    createdAt: 'x',
    updatedAt: 'x',
    createdBy: 'admin-1',
    updatedBy: 'admin-1',
    ...overrides,
  };
}

function result(packageId: string, visitWindowId: string, overrides: Partial<PackageAvailabilityResult> = {}): PackageAvailabilityResult {
  return {
    packageId,
    packageRevision: 3,
    vehicleType: 'SEDAN',
    visitWindowId,
    availabilityProfileHash: 'hash-secret',
    status: 'available',
    availableSubscriptions: 4,
    countClassification: 'exact',
    evaluationLimit: 20,
    inventoryMode: 'shadow',
    bookable: false,
    source: 'projection',
    reasonCode: 'internalReason',
    calculatedAt: '2027-01-04T02:59:30.000Z',
    freshUntil: '2027-01-04T03:01:30.000Z',
    ...overrides,
  } as PackageAvailabilityResult;
}

class FakeSource {
  readonly calls: GetPackageAvailabilityRequest[] = [];
  failure?: Error;
  respond: (request: GetPackageAvailabilityRequest) => PackageAvailabilityResult[] = (request) =>
    request.profiles.map((profile) => result(profile.packageId, profile.visitWindow.visitWindowId));

  salesEngine?: (call: number) => GetPackageAvailabilityResponse['salesEngine'];

  async getAvailability(request: GetPackageAvailabilityRequest): Promise<GetPackageAvailabilityResponse> {
    this.calls.push(request);
    if (this.failure) throw this.failure;
    const salesEngine = this.salesEngine?.(this.calls.length);
    return { communityId: request.communityId, results: this.respond(request), ...(salesEngine ? { salesEngine } : {}) };
  }
}

function harness(mode: PackageAvailabilityMode, packages: string[] = ['pkg-1'], controls?: Array<Record<string, unknown>>) {
  const source = new FakeSource();
  const advisor = new PackageAvailabilityAdvisor(source, () => mode);
  const repository = {
    listEnabledForCommunity: jest.fn(async () => controls ?? packages.map((id) => control(id))),
    getPackage: jest.fn(async (id: string) => ({ ...revision(id), SK: 'META', entityType: 'PlatformPackage' })),
    getRevision: jest.fn(async (id: string) => revision(id)),
    getSalesControl: jest.fn(async (id: string) => control(id)),
  };
  const service = new PlatformPackagesService(repository as never, {} as never, {} as never, {} as never, {} as never, () => NOW, advisor);
  return { source, service, repository };
}

const SECRET_FIELDS = ['availabilityProfileHash', 'source', 'reasonCode', 'inventoryMode', 'evaluationLimit', 'packageRevision', 'vehicleType', 'freshUntil', 'capacityPoolId', 'crewIds'];

describe('Phase 5 Catalog package availability', () => {
  // Phase 6 superseded "authoritative refused": the mode now resolves, and the activation registry (P6-T27..T31) gates bookability.
  it('P5-T61 resolves the availability mode safely: off by default, diagnostic refused in production, unknown values off', () => {
    expect(resolvePackageAvailabilityMode('', 'dev')).toBe(PACKAGE_AVAILABILITY_MODE.OFF);
    expect(resolvePackageAvailabilityMode('shadow', 'prd')).toBe(PACKAGE_AVAILABILITY_MODE.SHADOW);
    expect(resolvePackageAvailabilityMode('diagnostic', 'dev')).toBe(PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC);
    expect(resolvePackageAvailabilityMode('diagnostic', 'prd')).toBe(PACKAGE_AVAILABILITY_MODE.SHADOW);
    expect(resolvePackageAvailabilityMode('DIAGNOSTIC', 'Production')).toBe(PACKAGE_AVAILABILITY_MODE.SHADOW);
    expect(resolvePackageAvailabilityMode('authoritative', 'prd')).toBe(PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE);
    expect(resolvePackageAvailabilityMode('live', 'dev')).toBe(PACKAGE_AVAILABILITY_MODE.OFF);
  });

  it('P5-T62 maps results to a customer-safe view: exact counts only, capped as N+, internal states as unknown, never zero for unknown', () => {
    expect(toCustomerAvailability(result('p', 'w'))).toEqual({ status: 'available', availableSubscriptions: 4, countLabel: '4', bookable: false, asOf: '2027-01-04T02:59:30.000Z' });
    const capped = toCustomerAvailability(result('p', 'w', { availableSubscriptions: 20, countClassification: 'capped' }));
    expect(capped).toMatchObject({ status: 'available', minimumAvailableSubscriptions: 20, countLabel: '20+' });
    expect(capped).not.toHaveProperty('availableSubscriptions');
    expect(toCustomerAvailability(result('p', 'w', { availableSubscriptions: 12, countClassification: 'feasibleLowerBound' }))).toMatchObject({ minimumAvailableSubscriptions: 12, countLabel: '12+' });
    expect(toCustomerAvailability(result('p', 'w', { status: 'limited', availableSubscriptions: 2 }))).toMatchObject({ status: 'limited', availableSubscriptions: 2 });
    expect(toCustomerAvailability(result('p', 'w', { status: 'soldOut', availableSubscriptions: 0 }))).toMatchObject({ status: 'soldOut', availableSubscriptions: 0, countLabel: '0' });
    expect(toCustomerAvailability(result('p', 'w', { status: 'soldOut', availableSubscriptions: undefined, countClassification: 'unknown' }))).toEqual({ status: 'soldOut', bookable: false, asOf: '2027-01-04T02:59:30.000Z' });
    for (const status of ['unknown', 'inventoryStale', 'inventoryNotReady', 'supplyConflict', 'salesBlocked'] as const) {
      const view = toCustomerAvailability(result('p', 'w', { status, availableSubscriptions: 0, countClassification: 'unknown' }));
      expect(view).toEqual({ status: 'unknown', bookable: false });
    }
    expect(toCustomerAvailability(result('p', 'w', { status: 'horizonInsufficient', availableSubscriptions: undefined }))).toEqual({ status: 'horizonInsufficient', bookable: false });
    expect(toCustomerAvailability(undefined)).toEqual({ status: 'unknown', bookable: false });
    for (const field of SECRET_FIELDS) expect(capped).not.toHaveProperty(field);
  });

  it('P5-T63 diagnostic discovery attaches per-window availability built from the published revision, not caller input', async () => {
    const { source, service } = harness(PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC);
    source.respond = (request) => [
      result('pkg-1', 'morning'),
      result('pkg-1', 'evening', { status: 'soldOut', availableSubscriptions: 0 }),
    ].filter((row) => request.profiles.some((profile) => profile.visitWindow.visitWindowId === row.visitWindowId));
    const page = await service.discover({ query: { communityId: 'community-1', vehicleType: 'SUV', durationMinutes: '1', availableSubscriptions: '99' } } as never);

    expect(source.calls).toHaveLength(1);
    const [call] = source.calls;
    expect(call).toMatchObject({ communityId: 'community-1', autoRenew: true });
    expect(call.profiles.map((profile) => [profile.vehicleType, profile.visitWindow.visitWindowId, profile.services[0].durationMinutes])).toEqual([
      ['SUV', 'morning', 45],
      ['SUV', 'evening', 45],
    ]);
    expect(page.items[0].availability).toEqual({
      status: 'available',
      bookable: false,
      visitWindows: [
        { visitWindowId: 'morning', status: 'available', availableSubscriptions: 4, countLabel: '4', bookable: false, asOf: '2027-01-04T02:59:30.000Z' },
        { visitWindowId: 'evening', status: 'soldOut', availableSubscriptions: 0, countLabel: '0', bookable: false, asOf: '2027-01-04T02:59:30.000Z' },
      ],
    });
    const serialized = JSON.stringify(page.items[0].availability);
    expect(serialized).not.toContain('hash-secret');
    expect(serialized).not.toContain('internalReason');
    expect(serialized).not.toContain('projection');
  });

  it('P5-T63b an unsupported vehicle type is notSupported locally without asking Availability', async () => {
    const { source, service } = harness(PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC);
    const page = await service.discover({ query: { communityId: 'community-1', vehicleType: 'TRUCK' } } as never);
    expect(source.calls).toHaveLength(0);
    expect(page.items[0].availability).toMatchObject({ status: 'notSupported', visitWindows: [{ status: 'notSupported' }, { status: 'notSupported' }] });
  });

  it('P5-T64 shadow evaluates without changing the customer response; off never calls Availability', async () => {
    const shadow = harness(PACKAGE_AVAILABILITY_MODE.SHADOW);
    const shadowPage = await shadow.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(shadow.source.calls).toHaveLength(1);
    expect(shadowPage.items[0]).not.toHaveProperty('availability');

    const off = harness(PACKAGE_AVAILABILITY_MODE.OFF);
    const offPage = await off.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(off.source.calls).toHaveLength(0);
    expect(offPage.items[0]).not.toHaveProperty('availability');
    expect(Object.keys(offPage.items[0]).sort()).toEqual(Object.keys(shadowPage.items[0]).sort());
  });

  it('P5-T65 dependency failures and mismatched revisions become unknown; the listing still succeeds', async () => {
    const failing = harness(PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC);
    failing.source.failure = new PackageAvailabilityUnavailableError('timeout');
    const page = await failing.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(page.total).toBe(1);
    expect(page.items[0].availability).toMatchObject({ status: 'unknown', visitWindows: [{ status: 'unknown' }, { status: 'unknown' }] });
    expect(page.items[0].availability?.visitWindows[0]).not.toHaveProperty('availableSubscriptions');

    const stale = harness(PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC);
    stale.source.respond = (request) => request.profiles.map((profile) => result(profile.packageId, profile.visitWindow.visitWindowId, { packageRevision: 2 }));
    const stalePage = await stale.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(stalePage.items[0].availability?.status).toBe('unknown');

    expect(() => parsePackageAvailabilityResponse({ error: { code: 'VALIDATION_ERROR' } }, 'community-1')).toThrow(PackageAvailabilityUnavailableError);
    expect(() => parsePackageAvailabilityResponse({ data: { communityId: 'other', results: [] } }, 'community-1')).toThrow(PackageAvailabilityUnavailableError);
    const parsed = parsePackageAvailabilityResponse(
      { data: { communityId: 'community-1', results: [result('pkg-1', 'morning'), { ...result('pkg-1', 'evening'), status: 'Available' }, { ...result('pkg-1', 'x'), availableSubscriptions: -1 }] } },
      'community-1',
    );
    expect(parsed.results.map((row) => row.visitWindowId)).toEqual(['morning']);
  });

  it('P5-T66 package detail carries availability in diagnostic mode and validates startDate and autoRenew', async () => {
    const { source, service } = harness(PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC);
    const detail = await service.getCustomerPackage({ params: { packageId: 'pkg-1' }, query: { communityId: 'community-1', startDate: '2027-01-06', autoRenew: 'false' } } as never);
    expect(source.calls[0]).toMatchObject({ requestedStartDate: '2027-01-06', autoRenew: false });
    expect(detail.availability).toMatchObject({ status: 'available', visitWindows: [{ visitWindowId: 'morning' }, { visitWindowId: 'evening' }] });

    for (const startDate of ['2027-01-03', '2027-01-20', '06-01-2027']) {
      await expect(service.getCustomerPackage({ params: { packageId: 'pkg-1' }, query: { communityId: 'community-1', startDate } } as never)).rejects.toMatchObject({ statusCode: 400 });
    }
    await expect(service.discover({ query: { communityId: 'community-1', autoRenew: 'yes' } } as never)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('P5-T67 discovery honours the sales window, batches profiles within the per-request limit and shares the checkout requirements derivation', async () => {
    const packages = Array.from({ length: 15 }, (_, index) => `pkg-${index + 1}`);
    const controls = [
      ...packages.map((id) => control(id)),
      control('pkg-future', { effectiveFrom: '2027-02-01T00:00:00.000Z' }),
      control('pkg-ended', { effectiveUntil: '2027-01-01T00:00:00.000Z' }),
    ];
    const { source, service } = harness(PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC, packages, controls);
    const page = await service.discover({ query: { communityId: 'community-1' } } as never);
    expect(page.items.map((item) => item.packageId)).toEqual(packages);
    expect(source.calls.map((call) => call.profiles.length)).toEqual([25, 5]);
    expect(page.items.every((item) => item.availability?.status === 'available')).toBe(true);

    const repo = {
      getPackage: jest.fn(async () => ({ packageId: 'pkg-1', status: 'published', publishedVersion: 3 })),
      getSalesControl: jest.fn(async () => control('pkg-1')),
      getRevision: jest.fn(async () => revision('pkg-1')),
    };
    const resolved = await new AllocationRequirementsService(repo as never, () => NOW).resolve({ packageId: 'pkg-1', communityId: 'community-1', vehicleType: 'SEDAN', visitWindowId: 'morning' });
    const built = buildAllocationRequirements(
      { packageId: 'pkg-1', packageRevision: 3, communityId: 'community-1', vehicleType: 'SEDAN', visitWindowId: 'morning' },
      revision('pkg-1') as never,
      control('pkg-1') as never,
    );
    expect(built).toEqual(resolved);
  });
});

describe('Phase 6 Catalog authoritative availability', () => {
  const bookableResult = (request: GetPackageAvailabilityRequest) =>
    request.profiles.map((profile) =>
      result(profile.packageId, profile.visitWindow.visitWindowId, {
        inventoryMode: 'authoritative',
        bookable: true,
        ...(profile.visitWindow.visitWindowId === 'evening' ? { status: 'soldOut', availableSubscriptions: 0, bookable: false } : {}),
      }),
    );

  it('P6-T27 authoritative mode marks a window bookable only when Availability sells the community through V2', async () => {
    const { source, service } = harness(PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE);
    source.salesEngine = () => 'v2';
    source.respond = bookableResult;
    const page = await service.discover({ query: { communityId: 'community-1' } } as never);
    expect(page.items[0].availability).toMatchObject({
      status: 'available',
      bookable: true,
      visitWindows: [
        { visitWindowId: 'morning', status: 'available', bookable: true },
        { visitWindowId: 'evening', status: 'soldOut', bookable: false },
      ],
    });
  });

  it('P6-T28 the flag alone grants nothing: legacy communities are unannotated and diagnostic never sells', async () => {
    const legacy = harness(PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE);
    legacy.source.salesEngine = () => 'legacy';
    legacy.source.respond = bookableResult;
    const page = await legacy.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(page.items[0]).not.toHaveProperty('availability');

    const missing = harness(PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE);
    missing.source.respond = bookableResult;
    expect((await missing.service.discover({ query: { communityId: 'community-1' } } as never)).items[0]).not.toHaveProperty('availability');

    const diagnostic = harness(PACKAGE_AVAILABILITY_MODE.DIAGNOSTIC);
    diagnostic.source.salesEngine = () => 'v2';
    diagnostic.source.respond = bookableResult;
    const diagnosticPage = await diagnostic.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(diagnosticPage.items[0].availability?.bookable).toBe(false);
    expect(diagnosticPage.items[0].availability?.visitWindows.every((window) => window.bookable === false)).toBe(true);
  });

  it('P6-T29 a closed scope (migrating or paused) reads as unknown, never sold out, and is not bookable', async () => {
    const { source, service } = harness(PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE);
    source.salesEngine = () => 'closed';
    source.respond = (request) => request.profiles.map((profile) => result(profile.packageId, profile.visitWindow.visitWindowId, { status: 'soldOut', availableSubscriptions: 0 }));
    const page = await service.discover({ query: { communityId: 'community-1' } } as never);
    expect(page.items[0].availability).toEqual({
      status: 'unknown',
      bookable: false,
      visitWindows: [
        { visitWindowId: 'morning', status: 'unknown', bookable: false },
        { visitWindowId: 'evening', status: 'unknown', bookable: false },
      ],
    });
  });

  it('P6-T30 an engine flip between batches or a failed batch fails safe as closed', async () => {
    const packages = Array.from({ length: 15 }, (_, index) => `pkg-${index + 1}`);
    const flipped = harness(PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE, packages);
    flipped.source.salesEngine = (call) => (call === 1 ? 'v2' : 'closed');
    flipped.source.respond = bookableResult;
    const page = await flipped.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(flipped.source.calls).toHaveLength(2);
    expect(page.items.every((item) => item.availability?.status === 'unknown' && item.availability.bookable === false)).toBe(true);

    const failing = harness(PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE);
    failing.source.failure = new PackageAvailabilityUnavailableError('timeout');
    const failed = await failing.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(failed.items[0].availability).toMatchObject({ status: 'unknown', bookable: false });

    expect(parsePackageAvailabilityResponse({ data: { communityId: 'community-1', results: [], salesEngine: 'V2' } }, 'community-1').salesEngine).toBe('closed');
    expect(parsePackageAvailabilityResponse({ data: { communityId: 'community-1', results: [], salesEngine: 'v2' } }, 'community-1').salesEngine).toBe('v2');
    expect(parsePackageAvailabilityResponse({ data: { communityId: 'community-1', results: [] } }, 'community-1')).not.toHaveProperty('salesEngine');
  });

  it('P6-T31 a V2 result Availability did not mark bookable stays advisory; package detail follows the same rules', async () => {
    const { source, service } = harness(PACKAGE_AVAILABILITY_MODE.AUTHORITATIVE);
    source.salesEngine = () => 'v2';
    source.respond = (request) => request.profiles.map((profile) => result(profile.packageId, profile.visitWindow.visitWindowId, { bookable: false }));
    const detail = await service.getCustomerPackage({ params: { packageId: 'pkg-1' }, query: { communityId: 'community-1' } } as never);
    expect(detail.availability).toMatchObject({ status: 'available', bookable: false });
  });
});

describe('Phase 6 customer vendor field migration', () => {
  const original = process.env.CUSTOMER_PACKAGE_VENDOR_FIELDS;
  afterEach(() => {
    jest.resetModules();
    if (original === undefined) delete process.env.CUSTOMER_PACKAGE_VENDOR_FIELDS;
    else process.env.CUSTOMER_PACKAGE_VENDOR_FIELDS = original;
  });

  it('P6-T32 customer package reads keep vendor fields by default (deprecated) and drop them when omit is configured', async () => {
    const included = harness(PACKAGE_AVAILABILITY_MODE.OFF);
    const page = await included.service.discover({ query: { communityId: 'community-1' } } as never);
    expect(page.items[0]).toMatchObject({ vendorId: 'vendor-1', fulfilmentVendorIds: ['vendor-1'] });

    process.env.CUSTOMER_PACKAGE_VENDOR_FIELDS = 'omit';
    let omitted: { page: { items: Array<Record<string, unknown>> }; detail: Record<string, unknown> } | undefined;
    await jest.isolateModulesAsync(async () => {
      const { PlatformPackagesService: IsolatedService } = await import('./platform-packages.service');
      const { PackageAvailabilityAdvisor: IsolatedAdvisor } = await import('./package-availability-advisor');
      const repository = {
        listEnabledForCommunity: jest.fn(async () => [control('pkg-1')]),
        getPackage: jest.fn(async (id: string) => ({ ...revision(id), SK: 'META', entityType: 'PlatformPackage' })),
        getRevision: jest.fn(async (id: string) => revision(id)),
        getSalesControl: jest.fn(async (id: string) => control(id)),
      };
      const service = new IsolatedService(repository as never, {} as never, {} as never, {} as never, {} as never, () => NOW, new IsolatedAdvisor(new FakeSource(), () => 'off'));
      omitted = {
        page: (await service.discover({ query: { communityId: 'community-1' } } as never)) as never,
        detail: (await service.getCustomerPackage({ params: { packageId: 'pkg-1' }, query: { communityId: 'community-1' } } as never)) as never,
      };
    });
    for (const body of [omitted!.page.items[0], omitted!.detail]) {
      expect(body).not.toHaveProperty('vendorId');
      expect(body).not.toHaveProperty('fulfilmentVendorIds');
      expect(body).toHaveProperty('packageId', 'pkg-1');
    }
  });
});
