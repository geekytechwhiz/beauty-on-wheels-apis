import { ConditionalWriteConflictError } from '@api-hub/utils';

import { AllocationRequirementsService } from './allocation-requirements.service';
import { maxFutureStartDays, PlatformPackagesService } from './platform-packages.service';

const categoryId = 'fdd72eb1-2647-4b0a-b9df-347f96317e5d';
const COMMUNITY = 'community-1';

const admin = (body: unknown, params: Record<string, string> = {}, query: Record<string, string> = {}) => ({
  body, params, query,
  context: { userContext: { userId: 'admin-1', roles: ['ADMIN'] }, authContext: { identityId: 'admin-1', roles: ['ADMIN'] } },
}) as any;

const weekendPackage = (overrides: Record<string, unknown> = {}) => ({
  name: 'Weekend Full Wash',
  categoryId,
  billingPeriod: 'monthly',
  includedServices: [{ name: 'Full Wash', serviceKey: 'full_wash', categoryId, visitsPerPeriod: 4, durationMinutes: 30 }],
  vehiclePricing: [{ vehicleType: 'SEDAN', price: 120000, durationMinutes: 120 }],
  visitWindows: [{ visitWindowId: 'weekend', label: 'Weekend', startTime: '06:00', endTime: '18:00', preferredDays: ['SAT', 'SUN'] }],
  ...overrides,
});

/** Stores rows the way the repository does, including version conditions. */
class MemoryPackages {
  packages = new Map<string, any>();
  revisions = new Map<string, any>();
  sales = new Map<string, any>();
  history: any[] = [];
  async create(row: any) { this.packages.set(row.packageId, row); this.revisions.set(`${row.packageId}#${row.version}`, { ...row }); }
  async save(row: any, version: number) {
    if (this.packages.get(row.packageId)?.version !== version) throw new ConditionalWriteConflictError('version');
    return this.create(row);
  }
  async getPackage(id: string) { return this.packages.get(id) ?? null; }
  async getRevision(id: string, version: number) { return this.revisions.get(`${id}#${version}`) ?? null; }
  async listRevisions(id: string) { return [...this.revisions.values()].filter((row) => row.packageId === id); }
  async listAllIndex() { return [...this.packages.values()]; }
  async getSalesControl(id: string, community: string) { return this.sales.get(`${id}#${community}`) ?? null; }
  async listSalesControls(id: string) { return [...this.sales.values()].filter((row) => row.packageId === id); }
  async listSalesControlHistory(id: string, community: string) { return this.history.filter((row) => row.packageId === id && row.communityId === community).reverse(); }
  async listEnabledForCommunity(community: string) { return [...this.sales.values()].filter((row) => row.GSI3PK === `COMMUNITY#${community}` && row.enabled); }
  async saveSalesControl(row: any, version?: number) {
    const key = `${row.packageId}#${row.communityId}`;
    if (this.sales.get(key)?.version !== version) throw new ConditionalWriteConflictError('version');
    this.sales.set(key, row);
    this.history.push(row);
  }
}

function setup() {
  let now = '2027-01-01T04:00:00.000Z';
  const packages = new MemoryPackages();
  const commitments = { lookup: jest.fn() };
  const service = new PlatformPackagesService(
    packages as any,
    { findById: async () => ({ active: true }) } as any,
    { activeCommunityIds: async () => [COMMUNITY] } as any,
    { activeCommunityIds: async () => [COMMUNITY] } as any,
    commitments as any,
    () => now,
    { annotate: async () => undefined } as any,
  );
  const requirements = new AllocationRequirementsService(packages as any, () => now);
  const commit = (packageId: string, window: Record<string, unknown> = {}) =>
    commitments.lookup.mockResolvedValue([{
      commitmentId: 'cmt-1', vendorId: 'vendor-1', communityId: COMMUNITY, status: 'ACTIVE', quantity: 16, holdsCapacity: true,
      scope: { offeringId: packageId, label: 'Weekend' },
      window: { startDate: '2026-12-01', endDate: '2027-12-31', daysOfWeek: ['SAT', 'SUN'], dailyWindow: { startTime: '06:00', endTime: '18:00' }, ...window },
    }]);
  const publish = async (body: Record<string, unknown> = {}) => {
    const created = (await service.create(admin(weekendPackage(body)))) as any;
    await service.transition(admin({ expectedVersion: 1 }, { packageId: created.packageId }), 'published');
    return created.packageId as string;
  };
  const control = (packageId: string, body: Record<string, unknown>) =>
    service.updateSalesControl(admin({ enabled: true, reason: 'Weekend launch', ...body }, { packageId, communityId: COMMUNITY })) as Promise<any>;
  const linked = { fulfilmentVendorIds: ['vendor-1'], capacityCommitmentIds: ['cmt-1'] };
  const discover = async () => (await service.discover({ query: { communityId: COMMUNITY } } as any)).items as any[];
  const read = (packageId: string) => service.getCustomerPackage({ params: { packageId }, query: { communityId: COMMUNITY } } as any) as Promise<any>;
  const resolve = (packageId: string) => requirements.resolve({ packageId, communityId: COMMUNITY, vehicleType: 'SEDAN', visitWindowId: 'weekend' });
  return { service, packages, commit, publish, control, linked, discover, read, resolve, at: (value: string) => { now = value; } };
}

describe('evergreen packages', () => {
  it('EG-P01, P02, P03 sells a package without an end date after the six-month horizon', async () => {
    const t = setup();
    const packageId = await t.publish();
    t.commit(packageId);
    await t.control(packageId, t.linked);
    t.at('2027-09-01T04:00:00.000Z');
    const [item] = await t.discover();
    expect(item.packageId).toBe(packageId);
    expect(item).not.toHaveProperty('effectiveUntil');
    expect(item.recurrence).toEqual({ entitlementPolicy: 'fixedPerBillingCycle', visitsPerBillingCycle: 4, eligibleDays: ['SAT', 'SUN'] });
  });

  it('EG-P04 stops selling after an optional end date and can be made evergreen again', async () => {
    const t = setup();
    const packageId = await t.publish({ effectiveUntil: '2027-01-31' });
    t.commit(packageId);
    await t.control(packageId, t.linked);
    expect(await t.discover()).toHaveLength(1);
    t.at('2027-02-01T04:00:00.000Z');
    expect(await t.discover()).toHaveLength(0);
    await expect(t.read(packageId)).rejects.toThrow('not available');
    await expect(t.resolve(packageId)).rejects.toMatchObject({ code: 'PACKAGE_NOT_SELLABLE' });
    await t.service.patch(admin({ expectedVersion: 2, effectiveUntil: null }, { packageId }));
    await t.service.transition(admin({ expectedVersion: 3 }, { packageId }), 'published');
    expect(await t.discover()).toHaveLength(1);
  });

  it('rejects impossible and reversed dates', async () => {
    const t = setup();
    await expect(t.service.create(admin(weekendPackage({ effectiveUntil: '2027-02-30' })))).rejects.toThrow('validation');
    await expect(t.service.create(admin(weekendPackage({ effectiveFrom: '2027-03-01', effectiveUntil: '2027-02-01' })))).rejects.toThrow('validation');
    const packageId = await t.publish({ effectiveFrom: '2027-01-01' });
    await expect(t.service.patch(admin({ expectedVersion: 2, effectiveUntil: '2026-12-01' }, { packageId }))).rejects.toThrow('effectiveUntil');
  });

  it('EG-P05, P06, P07 pause and archive block purchase; resume restores it', async () => {
    const t = setup();
    const packageId = await t.publish();
    t.commit(packageId);
    await t.control(packageId, t.linked);
    await t.service.transition(admin({ expectedVersion: 2 }, { packageId }), 'paused');
    expect(await t.discover()).toHaveLength(0);
    await t.service.transition(admin({ expectedVersion: 3 }, { packageId }), 'published');
    expect(await t.discover()).toHaveLength(1);
    await t.service.transition(admin({ expectedVersion: 4 }, { packageId }), 'archived');
    expect(await t.discover()).toHaveLength(0);
    expect(await t.packages.listRevisions(packageId)).toHaveLength(5);
  });

  it('EG-R13 refuses to publish a window shorter than one visit', async () => {
    const t = setup();
    await expect(t.publish({
      visitWindows: [{ visitWindowId: 'short', label: 'Short', startTime: '06:00', endTime: '06:20', preferredDays: ['SAT'] }],
    })).rejects.toThrow('shorter than the longest visit');
  });
});

describe('evergreen sales controls', () => {
  it('EG-S01, S03 saves commercial intent before supply exists and stays unsellable', async () => {
    const t = setup();
    const packageId = await t.publish();
    const saved = await t.control(packageId, {});
    expect(saved).toMatchObject({ enabled: true, capacityCommitmentIds: [], operationalReadiness: { status: 'noVendorCommitment' } });
    expect(saved).not.toHaveProperty('effectiveUntil');
    expect(saved).not.toHaveProperty('vendorId');
    expect(await t.discover()).toHaveLength(0);
    await expect(t.read(packageId)).rejects.toThrow('not available');
    await expect(t.resolve(packageId)).rejects.toMatchObject({ code: 'PACKAGE_NOT_SELLABLE' });
  });

  it('a vendor without a commitment does not make a package sellable', async () => {
    const t = setup();
    const packageId = await t.publish();
    await t.control(packageId, { fulfilmentVendorIds: ['vendor-1'] });
    expect(await t.discover()).toHaveLength(0);
    await expect(t.read(packageId)).rejects.toThrow('not available');
  });

  it('EG-S04 becomes sellable once a compatible commitment is linked', async () => {
    const t = setup();
    const packageId = await t.publish();
    await t.control(packageId, {});
    t.commit(packageId);
    const saved = await t.control(packageId, { ...t.linked, expectedVersion: 1 });
    expect(saved.operationalReadiness.status).toBe('compatible');
    expect(await t.discover()).toHaveLength(1);
  });

  it('EG-R03 refuses the reported mismatch when sales open, naming both sides', async () => {
    const t = setup();
    const packageId = await t.publish({
      visitWindows: [{ visitWindowId: 'weekday', label: 'Weekday', startTime: '06:30', endTime: '09:30', preferredDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'] }],
    });
    t.commit(packageId);
    await expect(t.control(packageId, t.linked)).rejects.toMatchObject({
      code: 'SALES_PREREQUISITE_FAILED',
      statusCode: 409,
      details: [expect.objectContaining({ code: 'INCOMPATIBLE_SERVICE_DAYS', message: expect.stringContaining('SAT, SUN') })],
    });
    expect(t.packages.sales.size).toBe(0);
  });

  it('EG-R01 offers only the served day to customers, discovery and checkout planning', async () => {
    const t = setup();
    const packageId = await t.publish();
    t.commit(packageId, { daysOfWeek: ['SAT'] });
    await t.control(packageId, t.linked);
    expect((await t.discover())[0].visitWindows[0].preferredDays).toEqual(['SAT']);
    expect((await t.read(packageId)).visitWindows[0].preferredDays).toEqual(['SAT']);
    expect((await t.resolve(packageId)).visitWindow.preferredDays).toEqual(['SAT']);
  });

  it('EG-S05 closing records who and when, keeps history, and blocks new purchases', async () => {
    const t = setup();
    const packageId = await t.publish();
    t.commit(packageId);
    await t.control(packageId, t.linked);
    t.at('2027-01-05T04:00:00.000Z');
    const closed = await t.control(packageId, { ...t.linked, enabled: false, reason: 'Season over', expectedVersion: 1 });
    expect(closed).toMatchObject({ enabled: false, closedAt: '2027-01-05T04:00:00.000Z', closedBy: 'admin-1' });
    expect(await t.discover()).toHaveLength(0);
    const detail = (await t.service.get(admin({}, { packageId }, { salesHistoryCommunityId: COMMUNITY }))) as any;
    expect(detail.salesControlHistory.map((row: any) => [row.version, row.enabled, row.reason])).toEqual([
      [2, false, 'Season over'],
      [1, true, 'Weekend launch'],
    ]);
  });

  it('EG-S07 a stale version cannot reopen closed sales', async () => {
    const t = setup();
    const packageId = await t.publish();
    t.commit(packageId);
    await t.control(packageId, t.linked);
    await t.control(packageId, { ...t.linked, enabled: false, expectedVersion: 1 });
    await expect(t.control(packageId, { ...t.linked, expectedVersion: 1 })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(await t.discover()).toHaveLength(0);
  });

  it('requires a vendor when a commitment is linked', async () => {
    const t = setup();
    const packageId = await t.publish();
    await expect(t.control(packageId, { capacityCommitmentIds: ['cmt-1'] })).rejects.toThrow('validation');
  });

  it('lists readiness against the published revision, not the open draft', async () => {
    const t = setup();
    const packageId = await t.publish();
    t.commit(packageId);
    await t.control(packageId, t.linked);
    await t.service.patch(admin({ expectedVersion: 2, visitWindows: [{ visitWindowId: 'weekend', label: 'W', allDay: true, preferredDays: ['MON'] }] }, { packageId }));
    const page = (await t.service.listSalesControls(admin({}))) as any;
    expect(page.items[0]).toMatchObject({ eligibility: 'open', operationalReadiness: { status: 'compatible' } });
  });
});

describe('coming soon packages', () => {
  const list = async (t: ReturnType<typeof setup>, query: Record<string, string> = { includeComingSoon: 'true' }) =>
    (await t.service.discover({ query: { communityId: COMMUNITY, ...query } } as any)) as any;

  it('lists a package before its community start only on request, and refuses to sell it', async () => {
    const t = setup();
    const packageId = await t.publish();
    t.commit(packageId);
    await t.control(packageId, { ...t.linked, effectiveFrom: '2027-01-10T04:30:00.000Z' });
    expect(await list(t, {})).toEqual({ items: [], total: 0 });
    expect(await list(t, { includeComingSoon: 'false' })).toEqual({ items: [], total: 0 });
    const page = await list(t);
    expect(page).toMatchObject({ items: [], total: 0 });
    expect(page.comingSoon).toEqual([expect.objectContaining({
      packageId, name: 'Weekend Full Wash', salesStatus: 'comingSoon', purchasable: false,
      salesOpenAt: '2027-01-10T04:30:00.000Z', salesOpenOn: '2027-01-10',
      vehiclePricing: [{ vehicleType: 'SEDAN', price: 120000, durationMinutes: 120 }],
    })]);
    expect(page.comingSoon[0]).not.toHaveProperty('createdBy');
    await expect(t.read(packageId)).rejects.toThrow('not available');
    await expect(t.resolve(packageId)).rejects.toMatchObject({ code: 'PACKAGE_NOT_SELLABLE' });
  });

  it('moves to the sellable list at the start instant', async () => {
    const t = setup();
    const packageId = await t.publish();
    t.commit(packageId);
    await t.control(packageId, { ...t.linked, effectiveFrom: '2027-01-10T04:30:00.000Z' });
    t.at('2027-01-10T04:30:00.000Z');
    const page = await list(t);
    expect(page.items.map((item: any) => item.packageId)).toEqual([packageId]);
    expect(page.items[0]).not.toHaveProperty('salesStatus');
    expect(page.comingSoon).toEqual([]);
  });

  it('uses the later of the package day and the community start, in India time', async () => {
    const t = setup();
    const packageId = await t.publish({ effectiveFrom: '2027-01-15' });
    t.commit(packageId);
    await t.control(packageId, { ...t.linked, effectiveFrom: '2027-01-10T04:30:00.000Z' });
    const [item] = (await list(t)).comingSoon;
    expect(item).toMatchObject({ salesOpenAt: '2027-01-14T18:30:00.000Z', salesOpenOn: '2027-01-15' });
    await expect(t.read(packageId)).rejects.toThrow('not available');
    t.at('2027-01-14T18:30:00.000Z');
    expect((await list(t)).items).toHaveLength(1);
  });

  it('leaves out paused packages, closed sales and sales that end before they start', async () => {
    const t = setup();
    const packageId = await t.publish({ effectiveUntil: '2027-01-05' });
    t.commit(packageId);
    const soon = { ...t.linked, effectiveFrom: '2027-01-10T04:30:00.000Z' };
    await t.control(packageId, soon);
    expect((await list(t)).comingSoon).toEqual([]);

    const other = await t.publish();
    t.commit(other);
    await t.control(other, soon);
    expect((await list(t)).comingSoon).toHaveLength(1);
    await t.service.transition(admin({ expectedVersion: 2 }, { packageId: other }), 'paused');
    expect((await list(t)).comingSoon).toEqual([]);
    await t.service.transition(admin({ expectedVersion: 3 }, { packageId: other }), 'published');
    await t.control(other, { ...soon, enabled: false, expectedVersion: 1 });
    expect((await list(t)).comingSoon).toEqual([]);
  });

  it('rejects an unclear value', async () => {
    await expect(list(setup(), { includeComingSoon: 'yes' })).rejects.toThrow('includeComingSoon');
  });
});

describe('start-date setting', () => {
  it.each([['0', 0], ['14', 14], ['200', 7], ['abc', 7]])('reads %s as %i', (raw, expected) => {
    expect(maxFutureStartDays(raw)).toBe(expected);
  });

  it('EG-R01 carries a weekday rule from the package to capacity planning', async () => {
    const t = setup();
    const recurrence = { frequency: 'weekly', interval: 1, visitsPerWeek: 2, daysOfWeek: ['SAT', 'SUN'], entitlementPolicy: 'everyOccurrence' };
    const packageId = await t.publish({
      includedServices: [{ name: 'Full Wash', serviceKey: 'full_wash', categoryId, durationMinutes: 30, recurrence }],
    });
    t.commit(packageId);
    await t.control(packageId, t.linked);
    const [item] = await t.discover();
    expect(item.recurrence).toEqual({
      entitlementPolicy: 'everyOccurrence', visitsPerBillingCycle: 8, maxVisitsPerBillingCycle: 10, eligibleDays: ['SAT', 'SUN'],
      visitsPerCycleByService: [{ serviceKey: 'full_wash', min: 8, max: 10 }],
    });
    expect(item.includedServices[0].recurrence).toEqual(recurrence);
    expect((await t.resolve(packageId)).services[0].recurrence).toEqual(recurrence);
  });

  it('EG-R02 will not open sales on supply that serves only some of the days a rule needs', async () => {
    const t = setup();
    const packageId = await t.publish({
      includedServices: [{
        name: 'Full Wash', serviceKey: 'full_wash', categoryId, visitsPerPeriod: 8, durationMinutes: 30,
        recurrence: { frequency: 'weekly', visitsPerWeek: 2, daysOfWeek: ['SAT', 'SUN'], entitlementPolicy: 'everyOccurrence' },
      }],
    });
    t.commit(packageId, { daysOfWeek: ['SAT'] });
    await expect(t.control(packageId, t.linked)).rejects.toMatchObject({ code: 'SALES_PREREQUISITE_FAILED' });
  });

  it('EG-R03 checks a rule again when only another part of the package is edited', async () => {
    const t = setup();
    const packageId = await t.publish({
      includedServices: [{
        name: 'Full Wash', serviceKey: 'full_wash', categoryId, visitsPerPeriod: 8, durationMinutes: 30,
        recurrence: { frequency: 'weekly', visitsPerWeek: 2, daysOfWeek: ['SAT', 'SUN'], entitlementPolicy: 'everyOccurrence' },
      }],
    });
    const weekly = (await t.service.patch(admin({ expectedVersion: 2, billingPeriod: 'weekly' }, { packageId }))) as any;
    expect(weekly.includedServices[0].visitsPerPeriod).toBe(2);
    await expect(t.service.patch(admin({ expectedVersion: 3, billingPeriod: 'yearly' }, { packageId }))).rejects.toThrow('yearly billing');
    await expect(
      t.service.patch(admin({ expectedVersion: 3, visitWindows: [{ visitWindowId: 'weekend', label: 'Weekend', allDay: true, preferredDays: ['SAT'] }] }, { packageId })),
    ).rejects.toThrow('does not offer SUN');
  });
});
