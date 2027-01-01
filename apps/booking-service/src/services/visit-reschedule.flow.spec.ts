/** Moving a package wash through the real service and the real crew rule, over in-memory vendor data. */
import { ConditionalWriteConflictError, type LambdaRequest } from '@api-hub/utils';

import type { CustomerPlanRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { DefaultCrewService } from './default-crew.service';
import { PackageVisitsService } from './package-visits.service';

jest.mock('@api-hub/event-platform', () => ({
  ...jest.requireActual('@api-hub/event-platform'),
  // Every crew works the morning, every day.
  resolveCrewDaySchedules: (_supply: unknown, crewIds: string[]) => crewIds.map((crewId) => ({ crewId })),
  productiveSegments: () => [{ start: 360, end: 720 }],
}));

const plan = {
  planId: 'plan-1', customerId: 'customer-1', vendorId: 'vendor-1', packageId: 'pkg', offeringId: 'pkg', paymentStatus: 'PAID', status: 'ACTIVE',
  offeredServiceDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'], visitWindowId: 'morning',
  visitWindow: { visitWindowId: 'morning', label: 'Morning', startTime: '06:00', endTime: '10:00', timezone: 'Asia/Kolkata', preferredDays: ['MON', 'THU'] },
  location: { fulfilmentType: 'community', communityId: 'c1' }, entitlements: [], version: 2,
} as unknown as CustomerPlanRecord;
const wash = (visitId: string, serviceDate: string, extra: Partial<PackageVisitRecord> = {}) => ({
  visitId, planId: 'plan-1', customerId: 'customer-1', vendorId: 'vendor-1', communityId: 'c1', serviceId: 'wash', serviceName: 'Wash', sequence: 1,
  ordinal: Number(visitId.replace(/\D/g, '')), status: 'SCHEDULED', durationMinutes: 30, serviceDate, scheduleStartDate: serviceDate, scheduleEndDate: serviceDate,
  visitWindowSnapshot: { visitWindowId: 'morning', startTime: '06:00', endTime: '10:00', timezone: 'Asia/Kolkata' }, scheduleHistory: [], version: 1,
  crewAssignment: { crewId: 'crew-1', assignedAt: 'x', assignedBy: 'capacityCommitment' }, ...extra,
}) as unknown as PackageVisitRecord;

function setup(visits = [wash('v1', '2027-01-04'), wash('v2', '2027-01-07')], others: PackageVisitRecord[] = []) {
  const rows = new Map(visits.map((visit) => [visit.visitId, visit]));
  const save = (next: PackageVisitRecord, version: number) => {
    if (rows.get(next.visitId)?.version !== version) throw new ConditionalWriteConflictError('version');
    rows.set(next.visitId, next);
  };
  const plans = {
    getPlan: async () => plan, savePlan: async () => plan, getVisit: async (_plan: string, id: string) => rows.get(id) ?? null,
    listVisits: async () => [...rows.values()], listVendorVisitsForDate: async (_vendor: string, date: string) => [...rows.values(), ...others].filter((visit) => visit.serviceDate === date),
    saveVisit: jest.fn(async (next: PackageVisitRecord, version: number) => save(next, version)),
    saveVisitAssignmentWithHistory: jest.fn(async ({ next, expectedVersion }: { next: PackageVisitRecord; expectedVersion: number }) => save(next, expectedVersion)),
  };
  const supply = { commitmentId: 'cm', communityId: 'c1', crewIds: ['crew-1'], status: 'ACTIVE', effectiveFrom: '2026-12-01', effectiveTo: '2027-12-31', supportedOfferingIds: ['pkg'], workforce: { maxVisitsPerDay: 1 }, legacy: { quantity: 1 } };
  const listSupply = jest.fn().mockResolvedValue([supply]);
  const crews = { listCrews: async () => [{ crewId: 'crew-1', vendorId: 'vendor-1', status: 'ACTIVE', active: true, staff: [{ staffId: 's1', status: 'ACTIVE', name: 'A B' }] }] };
  const reserve = jest.fn();
  const service = new PackageVisitsService(plans as any, { reserveBooking: reserve } as any, { reserveVisitCapacity: reserve } as any, undefined as any, undefined as any, {} as any, crews as any, undefined, undefined,
    () => new DefaultCrewService(plans as any, { listSupply } as any, crews as any));
  const request = (body?: unknown, customer = 'customer-1') => ({
    body, pathParameters: { planId: 'plan-1', visitId: 'v1' }, 
    // As the middleware delivers it: path and query values together in `params`.
    params: { planId: 'plan-1', visitId: 'v1', include: 'rescheduleOptions' },
    context: { authContext: { userId: customer, roles: [], permissions: [], claims: {} } }, event: { headers: { 'Idempotency-Key': 'move-key' } },
  }) as unknown as LambdaRequest;
  return {
    rows, plans, listSupply, reserve,
    options: async () => ((await service.get(request())) as { rescheduleOptions?: Array<{ date: string }> }).rescheduleOptions!,
    move: (date: string, extra = {}, customer?: string) => service.reschedule(request({ date, ...extra }, customer)),
  };
}

describe('moving a package wash', () => {
  beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] }); jest.setSystemTime(new Date('2027-01-01T08:00:00.000Z')); });
  afterEach(() => jest.useRealTimers());

  it('offers the days of the package that still have a crew with room', async () => {
    const t = setup(undefined, [wash('v9', '2027-01-05', { planId: 'plan-2' })]);
    const options = await t.options();
    expect(options[0]).toEqual({ date: '2027-01-06', startTime: '06:00', endTime: '10:00', timezone: 'Asia/Kolkata' });
    const dates = options.map((option) => option.date);
    // 4 and 7 January hold this plan's own washes, 5 January is full, 9 and 10 January are a weekend.
    for (const closed of ['2027-01-04', '2027-01-05', '2027-01-07', '2027-01-09', '2027-01-10']) expect(dates).not.toContain(closed);
    expect(dates.at(-1)).toBe('2027-02-15');
  });

  it('moves the wash with its window and crew, and reserves no branch slot', async () => {
    const t = setup();
    const moved = await t.move('2027-01-06', { startTime: '06:00' });
    expect(moved).toMatchObject({ serviceDate: '2027-01-06', scheduleStartDate: '2027-01-06', scheduleEndDate: '2027-01-06', status: 'SCHEDULED' });
    expect(t.rows.get('v1')).toMatchObject({
      version: 2, crewAssignment: { crewId: 'crew-1' },
      scheduleHistory: [{ action: 'rescheduled', by: 'customer-1', from: { date: '2027-01-04' }, to: { date: '2027-01-06' } }],
    });
    expect(t.reserve).not.toHaveBeenCalled();
    await t.move('2027-01-06');
    expect(t.rows.get('v1')?.version).toBe(2);
  });

  it.each([
    ['a full day', '2027-01-05'], ['a day the package does not offer', '2027-01-09'], ['a day with another wash of the plan', '2027-01-07'],
    ['today', '2027-01-01'], ['a day too far ahead', '2027-02-16'],
  ])('refuses %s and keeps the wash', async (_case, date) => {
    const t = setup(undefined, [wash('v9', '2027-01-05', { planId: 'plan-2' })]);
    await expect(t.move(date)).rejects.toMatchObject({ code: 'RESCHEDULE_DATE_UNAVAILABLE' });
    expect(t.rows.get('v1')).toMatchObject({ serviceDate: '2027-01-04', version: 1 });
  });

  it('refuses another window, a bad date, a wash whose time has passed and another customer', async () => {
    await expect(setup().move('2027-01-06', { startTime: '16:00' })).rejects.toMatchObject({ code: 'INVALID_SCHEDULE' });
    await expect(setup().move('soon')).rejects.toMatchObject({ code: 'INVALID_SCHEDULE' });
    await expect(setup([wash('v1', '2027-01-01')]).move('2027-01-06')).rejects.toMatchObject({ code: 'VISIT_WINDOW_ELAPSED' });
    await expect(setup([wash('v1', '2027-01-04', { status: 'IN_PROGRESS' })]).move('2027-01-06')).rejects.toMatchObject({ code: 'VISIT_NOT_SCHEDULED' });
    await expect(setup().move('2027-01-06', {}, 'customer-2')).rejects.toThrow();
  });

  it('says so when the crews cannot be read, instead of showing no days', async () => {
    const t = setup();
    t.listSupply.mockRejectedValue(new Error('down'));
    await expect(t.options()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    await expect(t.move('2027-01-06')).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });
});
