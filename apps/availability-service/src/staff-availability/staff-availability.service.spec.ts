import '../capacity-inventory/testing/capacity-test-env.test-helper';

import type { LambdaRequest } from '@api-hub/utils';

import type { VendorMembership, VendorMembershipResolver } from '../auth/vendor-membership.client';
import { VendorMembershipUnavailableError } from '../auth/vendor-membership.client';
import { createCapacityTestStore } from '../capacity-inventory/testing/capacity-store.test-helper';
import { getVendorStaffAvailability } from '../handlers/staff-availability';
import { STAFF_AVAILABILITY_STATUS } from './staff-availability';
import { StaffAvailabilityRepository } from './staff-availability.repository';
import { StaffAvailabilityService } from './staff-availability.service';
import { VendorRosterUnavailableError, type RosterStaff, type VendorRosterGateway } from './vendor-roster.client';

jest.setTimeout(60_000);

const store = createCapacityTestStore();
const TODAY = '2027-01-04';

const MEMBERSHIPS: Record<string, VendorMembership> = {
  'user-s1': { role: 'staff', vendorId: 'vendor-1', staffId: 's1', active: true },
  'user-s2': { role: 'staff', vendorId: 'vendor-1', staffId: 's2', active: true },
  'user-s9': { role: 'staff', vendorId: 'vendor-1', staffId: 's9', active: true },
  'user-x1': { role: 'staff', vendorId: 'vendor-2', staffId: 'x1', active: true },
  'user-off': { role: 'staff', vendorId: 'vendor-1', staffId: 's4', active: false },
  'owner-1': { role: 'owner', vendorId: 'vendor-1', active: true },
  'owner-2': { role: 'owner', vendorId: 'vendor-2', active: true },
};

class FakeMemberships implements VendorMembershipResolver {
  down = false;
  async resolve(userId: string): Promise<VendorMembership> {
    if (this.down) throw new VendorMembershipUnavailableError();
    return MEMBERSHIPS[userId] ?? { role: 'none', active: false };
  }
}

class FakeRoster implements VendorRosterGateway {
  down = false;
  staff: RosterStaff[] = [
    { staffId: 's1', name: 'Asha', crewIds: ['crew-1'] },
    { staffId: 's2', crewIds: ['crew-1'] },
    { staffId: 's3', crewIds: ['crew-2'] },
  ];
  async listActiveCrewStaff(): Promise<RosterStaff[]> {
    if (this.down) throw new VendorRosterUnavailableError('down');
    return this.staff;
  }
}

let memberships: FakeMemberships;
let roster: FakeRoster;
let service: StaffAvailabilityService;

function request(userId: string, input: {
  path?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  roles?: string[];
} = {}): LambdaRequest {
  return {
    context: { authContext: { userId, roles: input.roles ?? [] } },
    pathParameters: input.path ?? {},
    params: { ...(input.path ?? {}) },
    body: input.body,
    event: { queryStringParameters: input.query ?? {} },
  } as unknown as LambdaRequest;
}

const declare = (userId: string, date: string, body: unknown) =>
  service.declareMyDay(request(userId, { path: { date }, body }));

beforeEach(async () => {
  await store.reset();
  memberships = new FakeMemberships();
  roster = new FakeRoster();
  service = new StaffAvailabilityService(
    new StaffAvailabilityRepository(),
    memberships,
    roster,
    { maxFutureDays: 14, maxRangeDays: 31 },
    () => new Date('2027-01-04T00:30:00.000Z'),
  );
});

afterAll(async () => {
  await store.teardown();
});

describe('announcing a declared day', () => {
  const announcing = (announce: jest.Mock) =>
    new StaffAvailabilityService(
      new StaffAvailabilityRepository(), memberships, roster, { maxFutureDays: 14, maxRangeDays: 31 },
      () => new Date('2027-01-04T00:30:00.000Z'), async () => undefined, announce,
    );

  it('announces each change once, without the reason or note', async () => {
    const announce = jest.fn().mockResolvedValue(undefined);
    const body = { status: 'unavailable', reason: 'sick', note: 'Private' };
    const declareDay = () => announcing(announce).declareMyDay(request('user-s1', { path: { date: TODAY }, body }));
    await declareDay();
    await declareDay();
    expect(announce.mock.calls).toEqual([[{
      vendorId: expect.any(String), staffId: 's1', date: TODAY, status: 'unavailable', aggregateVersion: 1, occurredAt: '2027-01-04T00:30:00.000Z',
    }]]);
  });

  it('keeps the declaration when the announcement fails', async () => {
    const down = jest.fn().mockRejectedValue(new Error('bus unavailable'));
    await expect(announcing(down).declareMyDay(request('user-s1', { path: { date: TODAY }, body: { status: 'available' } })))
      .resolves.toMatchObject({ status: 'available', revision: 1 });
  });
});

describe('Phase 8.4 G-02 staff availability', () => {
  it('P84-S01 declares a day and derives notConfirmed for undeclared days', async () => {
    const day = await declare('user-s1', '2027-01-05', { status: 'unavailable', reason: 'leave', note: 'Family function' });
    expect(day).toMatchObject({ staffId: 's1', status: 'unavailable', reason: 'leave', revision: 1, editable: true });
    await expect(service.getMyDay(request('user-s1', { path: { date: '2027-01-05' } })))
      .resolves.toMatchObject({ status: 'unavailable', revision: 1 });
    const range = await service.listMine(request('user-s1', { query: { fromDate: TODAY, toDate: '2027-01-06' } }));
    expect(range.days.map((entry) => entry.status)).toEqual(['notConfirmed', 'unavailable', 'notConfirmed']);
    expect(range.days[0]).not.toHaveProperty('revision');
    const items = await store.dump();
    expect(items.filter((item) => String(item.PK).startsWith('STAFF_AVAILABILITY#'))).toHaveLength(2);
  });

  it('P84-S02 takes staff identity only from Vendor membership', async () => {
    await expect(declare('user-s1', TODAY, { status: 'available', staffId: 's2' }))
      .rejects.toThrow('Request validation failed');
    await expect(declare('owner-1', TODAY, { status: 'available' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'STAFF_ACCESS_REQUIRED' });
    await expect(declare('user-off', TODAY, { status: 'available' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'STAFF_INACTIVE' });
    await expect(declare('stranger', TODAY, { status: 'available' }))
      .rejects.toMatchObject({ statusCode: 403 });
    memberships.down = true;
    await expect(declare('user-s1', TODAY, { status: 'available' }))
      .rejects.toMatchObject({ statusCode: 503, code: 'VENDOR_MEMBERSHIP_UNAVAILABLE' });
    expect(await store.dump()).toHaveLength(0);
  });

  it('P84-S03 fences updates by revision and keeps a history row per change', async () => {
    await declare('user-s1', TODAY, { status: 'available' });
    await expect(declare('user-s1', TODAY, { status: 'unavailable', reason: 'sick' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'AVAILABILITY_REVISION_CONFLICT', metadata: { currentRevision: 1 } });
    await expect(declare('user-s1', TODAY, { status: 'unavailable', reason: 'sick', expectedRevision: 3 }))
      .rejects.toMatchObject({ statusCode: 409 });
    const updated = await declare('user-s1', TODAY, { status: 'unavailable', reason: 'sick', expectedRevision: 1 });
    expect(updated).toMatchObject({ status: 'unavailable', reason: 'sick', revision: 2 });
    const history = (await store.dump()).filter((item) => String(item.SK).startsWith('HISTORY#'));
    expect(history.map((item) => [item.revision, item.status, item.previousStatus])).toEqual([
      [1, 'available', undefined],
      [2, 'unavailable', 'available'],
    ]);
  });

  it('P84-S04 treats a repeated declaration as a no-op', async () => {
    await declare('user-s1', TODAY, { status: 'unavailable', reason: 'personal' });
    const again = await declare('user-s1', TODAY, { status: 'unavailable', reason: 'personal' });
    expect(again.revision).toBe(1);
    expect((await store.dump()).filter((item) => String(item.SK).startsWith('HISTORY#'))).toHaveLength(1);
  });

  it('P84-S05 enforces the declaration window and body rules', async () => {
    await expect(declare('user-s1', '2027-01-03', { status: 'available' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'AVAILABILITY_DATE_NOT_EDITABLE' });
    await expect(declare('user-s1', '2027-01-19', { status: 'available' }))
      .rejects.toMatchObject({ statusCode: 422 });
    await expect(declare('user-s1', '2027-01-18', { status: 'available' })).resolves.toMatchObject({ revision: 1 });
    await expect(declare('user-s1', TODAY, { status: 'available', reason: 'leave' }))
      .rejects.toThrow('Request validation failed');
    await expect(declare('user-s1', TODAY, { status: 'notConfirmed' }))
      .rejects.toThrow('Request validation failed');
    await expect(service.listMine(request('user-s1', { query: { fromDate: TODAY, toDate: '2027-02-10' } })))
      .rejects.toThrow('Date range must not exceed 31 days');
    const past = await service.getMyDay(request('user-s1', { path: { date: '2027-01-01' } }));
    expect(past).toMatchObject({ status: 'notConfirmed', editable: false });
  });

  it('P84-S06 manager view derives notConfirmed from the active crew roster', async () => {
    await declare('user-s1', TODAY, { status: 'available' });
    await declare('user-s2', TODAY, { status: 'unavailable', reason: 'leave' });
    await declare('user-s9', TODAY, { status: 'available' });
    await declare('user-x1', TODAY, { status: 'unavailable', reason: 'sick' });
    const view = await service.listForManager(request('owner-1', { path: { vendorId: 'vendor-1' }, query: { date: TODAY } }));
    expect(view.rosterAvailable).toBe(true);
    expect(view.days).toHaveLength(1);
    expect(view.days[0].summary).toEqual({ available: 2, unavailable: 1, notConfirmed: 1 });
    expect(view.days[0].staff.map((entry) => [entry.staffId, entry.status, entry.onActiveCrew])).toEqual([
      ['s1', 'available', true],
      ['s2', 'unavailable', true],
      ['s3', 'notConfirmed', true],
      ['s9', 'available', false],
    ]);
    expect(view.days[0].staff[0]).toMatchObject({ name: 'Asha', crewIds: ['crew-1'] });
    expect(JSON.stringify(view)).not.toContain('x1');
  });

  it('P84-S07 reports an unknown roster instead of fabricating notConfirmed counts', async () => {
    await declare('user-s1', TODAY, { status: 'available' });
    roster.down = true;
    const view = await service.listForManager(request('owner-1', { path: { vendorId: 'vendor-1' }, query: { date: TODAY } }));
    expect(view.rosterAvailable).toBe(false);
    expect(view.days[0].summary).toEqual({ available: 1, unavailable: 0, notConfirmed: null });
    expect(view.days[0].staff.map((entry) => entry.staffId)).toEqual(['s1']);
  });

  it('P84-S08 restricts the manager view to the vendor owner or a platform admin', async () => {
    const forVendor = (userId: string, roles?: string[]) =>
      service.listForManager(request(userId, { path: { vendorId: 'vendor-1' }, query: { date: TODAY }, roles }));
    await expect(forVendor('owner-2')).rejects.toMatchObject({ statusCode: 403 });
    await expect(forVendor('user-s1')).rejects.toMatchObject({ statusCode: 403 });
    await expect(forVendor('admin-1', ['platform_admin'])).resolves.toMatchObject({ vendorId: 'vendor-1' });
    memberships.down = true;
    await expect(forVendor('owner-1')).rejects.toMatchObject({ statusCode: 503 });
  });

  it('P84-S09 lets exactly one of two concurrent first declarations win', async () => {
    const results = await Promise.allSettled([
      declare('user-s1', TODAY, { status: 'available' }),
      declare('user-s1', TODAY, { status: 'unavailable', reason: 'sick' }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ statusCode: 409, code: 'AVAILABILITY_REVISION_CONFLICT' });
    const rows = (await store.dump()).filter((item) => String(item.SK).startsWith('DATE#'));
    expect(rows).toHaveLength(1);
    expect(rows[0].revision).toBe(1);
  });

  it('P84-S10 internal read refuses HTTP events and validates input', async () => {
    await expect(getVendorStaffAvailability({ httpMethod: 'GET' } as never))
      .resolves.toMatchObject({ error: { statusCode: 403 } });
    await expect(getVendorStaffAvailability({ fromDate: TODAY }))
      .resolves.toMatchObject({ error: { statusCode: 400 } });
  });

  it('records a WhatsApp availability answer only for the matching staff member', async () => {
    await expect(service.declareForStaff({
      vendorId: 'vendor-1', staffId: 's1', userId: 'user-s1', date: TODAY, status: 'available',
    })).resolves.toMatchObject({ staffId: 's1', date: TODAY, status: 'available' });
    await expect(service.declareForStaff({
      vendorId: 'vendor-1', staffId: 's2', userId: 'user-s1', date: TODAY, status: 'unavailable',
    })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('P84-S11 never stores notConfirmed', async () => {
    await service.listForManager(request('owner-1', { path: { vendorId: 'vendor-1' }, query: { fromDate: TODAY, toDate: '2027-01-10' } }));
    expect(await store.dump()).toHaveLength(0);
    expect(STAFF_AVAILABILITY_STATUS.NOT_CONFIRMED).toBe('notConfirmed');
  });
});
