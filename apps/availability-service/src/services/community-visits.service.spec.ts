import { ConflictError, LambdaRequest } from '@api-hub/utils';

import { visitIdFor } from '../domain/community-visits';
import { CommunityVisitScheduleRecord, MemoryCommunityVisitStore } from '../repositories/community-visits.repository';
import { CommunityVisitsService, VISIT_PERMISSION, VisitActor } from './community-visits.service';
import { LegacyCapacityClosedError } from '../capacity-inventory/services/legacy-sales-guard';

const vendorId = 'vendor-1';
const communityId = 'community-ivy';
const otherCommunity = 'community-abad';
const now = new Date('2026-10-24T08:00:00.000Z');

function request(): LambdaRequest {
  return { context: { userContext: { userId: 'user-1' } } } as LambdaRequest;
}

function actor(overrides: Partial<VisitActor> = {}): VisitActor {
  return {
    userId: 'user-1',
    vendorId,
    role: 'owner',
    permissions: [VISIT_PERMISSION.VIEW, VISIT_PERMISSION.PUBLISH, VISIT_PERMISSION.MANAGE],
    vendorActive: true,
    communityIds: [communityId, otherCommunity],
    ...overrides,
  };
}

const emptyHolidays = { listVendorHolidays: async () => [] };

function serviceFor(current = actor(), clock = now) {
  const store = new MemoryCommunityVisitStore();
  const service = new CommunityVisitsService(
    store,
    { resolve: async () => current },
    () => clock,
    emptyHolidays as never,
  );
  return { store, service };
}

function customerRequest(userId = 'customer-1'): LambdaRequest {
  return { context: { authContext: { userId }, userContext: { userId } } } as LambdaRequest;
}

const morning: CommunityVisitScheduleRecord = {
  scheduleId: 'cvr_morning',
  vendorId,
  communityId,
  communityName: 'Ivy League',
  locality: 'Kakkanad',
  city: 'Kochi',
  timezone: 'Asia/Kolkata',
  days: [0, 1, 2, 3, 4],
  startTime: '05:00',
  endTime: '09:00',
  effectiveDate: '2026-10-26',
  capacity: 8,
  bookingCutoffMinutes: 120,
  oneOff: false,
  active: true,
  version: 1,
  createdAt: now.toISOString(),
  updatedAt: now.toISOString(),
  updatedBy: 'user-1',
};

function saveSchedule(store: MemoryCommunityVisitStore, overrides: Partial<CommunityVisitScheduleRecord> = {}): void {
  const schedule = { ...morning, ...overrides };
  store.schedules.set(schedule.scheduleId, schedule);
}

describe('community visit service', () => {
  it('generates each dated visit of a saved schedule once', async () => {
    const { service, store } = serviceFor();
    saveSchedule(store);
    const first = await service.listVisits(request(), vendorId, { limit: 50 });
    const visits = await service.listVisits(request(), vendorId, { limit: 50 });
    const ids = visits.items.map((visit) => visit.visitId);
    expect(ids).toEqual(first.items.map((visit) => visit.visitId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(visits.items.every((visit) => visit.overnight === false)).toBe(true);
    expect(visits.items.some((visit) => visit.date === '2026-10-26')).toBe(true);
  });

  it('generates night, weekend, and one-off visits without changing the series', async () => {
    const { service, store } = serviceFor();
    saveSchedule(store, { scheduleId: 'cvr_night', days: [0, 2, 4], startTime: '22:00', endTime: '02:00', communityId: otherCommunity });
    saveSchedule(store, { scheduleId: 'cvr_weekend', days: [5, 6], startTime: '07:00', endTime: '18:00' });
    saveSchedule(store, { scheduleId: 'cvr_one', communityId: otherCommunity, oneOff: true, days: [], effectiveDate: '2026-11-20', startTime: '07:00', endTime: '18:00' });
    const visits = await service.listVisits(request(), vendorId, { limit: 50 });
    expect(visits.items.some((visit) => visit.overnight && visit.date === '2026-10-26')).toBe(true);
    expect(visits.items.some((visit) => visit.oneOff && visit.date === '2026-11-20')).toBe(true);
    const series = visits.items.filter((visit) => visit.communityId === otherCommunity && !visit.oneOff);
    expect(series.every((visit) => visit.startTime === '22:00')).toBe(true);
  });

  it('keeps a booked occurrence when the series changes', async () => {
    const { service, store } = serviceFor();
    saveSchedule(store);
    const visit = (await service.listVisits(request(), vendorId, { limit: 1 })).items[0];
    const hold = await service.createHold(customerRequest(), { vendorId, visitId: visit.visitId, units: 1, idempotencyKey: 'book' });
    await service.confirmHold({ holdId: hold.holdId, bookingId: 'booking-1' });
    saveSchedule(store, { days: [5], startTime: '07:00', endTime: '12:00', version: 2 });
    const after = await service.listVisits(request(), vendorId, { limit: 50 });
    expect(after.items.find((item) => item.visitId === visit.visitId)).toMatchObject({ startTime: '05:00', bookedCount: 1, status: 'scheduled' });
  });

  it('shows staff only the visit reserved for them', async () => {
    const owner = serviceFor();
    saveSchedule(owner.store);
    const visit = (await owner.service.listVisits(request(), vendorId, { limit: 5 })).items[0];
    owner.store.reservations.set('booking-1', { visitId: visit.visitId, bookingId: 'booking-1', vendorId, units: 1, staffId: 'staff-1', status: 'booked' });
    const staff = new CommunityVisitsService(owner.store, {
      resolve: async () => actor({ role: 'staff', staffId: 'staff-1', permissions: [VISIT_PERMISSION.VIEW], communityIds: [] }),
    }, () => now);
    const visible = await staff.listVisits(request(), vendorId, { limit: 20 });
    expect(visible.items.map((item) => item.visitId)).toEqual([visit.visitId]);
    expect(visible.items[0].bookingIds).toEqual(['booking-1']);
    const other = new CommunityVisitsService(owner.store, {
      resolve: async () => actor({ role: 'staff', staffId: 'staff-2', permissions: [VISIT_PERMISSION.VIEW], communityIds: [] }),
    }, () => now);
    expect((await other.listVisits(request(), vendorId, { limit: 20 })).items).toEqual([]);
  });

  it('uses a stable visit id for the Sunday overnight occurrence', () => {
    expect(visitIdFor('cvr_community-ivy', '2026-10-25')).toMatch(/^vst_[a-f0-9]{24}$/);
  });

  it('lists bookable community occurrences by community and date range with optional vendor filter', async () => {
    const { service, store } = serviceFor();
    saveSchedule(store);
    await service.listVisits(request(), vendorId, { limit: 50 });
    const empty = await service.listBookableOccurrences(customerRequest(), {
      communityId: 'community-missing',
      fromDate: '2026-10-26',
      toDate: '2026-10-31',
    });
    expect(empty.items).toEqual([]);
    const page = await service.listBookableOccurrences(customerRequest(), {
      communityId,
      fromDate: '2026-10-26',
      toDate: '2026-10-31',
      vendorId,
    });
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((item) => item.communityId === communityId && item.vendorId === vendorId && item.available > 0)).toBe(true);
    const otherVendor = await service.listBookableOccurrences(customerRequest(), {
      communityId,
      fromDate: '2026-10-26',
      toDate: '2026-10-31',
      vendorId: 'vendor-other',
    });
    expect(otherVendor.items).toEqual([]);
  });

  it('refuses legacy community-visit holds once the scope leaves legacy, without consuming capacity', async () => {
    const store = new MemoryCommunityVisitStore();
    const open = { assertLegacySalesOpen: jest.fn().mockResolvedValue(undefined) };
    const publisher = new CommunityVisitsService(store, { resolve: async () => actor() }, () => now, emptyHolidays as never, 600, open);
    saveSchedule(store);
    const visit = (await publisher.listVisits(request(), vendorId, { limit: 1 })).items[0];
    const closed = { assertLegacySalesOpen: jest.fn().mockRejectedValue(new LegacyCapacityClosedError('closed', { scopeId: 'scope-1' })) };
    const service = new CommunityVisitsService(store, { resolve: async () => actor() }, () => now, emptyHolidays as never, 600, closed);
    await expect(service.createHold(customerRequest(), { vendorId, visitId: visit.visitId, units: 1, idempotencyKey: 'hold-closed' }))
      .rejects.toMatchObject({ code: 'LEGACY_CAPACITY_CLOSED', statusCode: 409 });
    expect(closed.assertLegacySalesOpen).toHaveBeenCalledWith({ vendorId, communityId });
    const after = await store.getVisit(vendorId, visit.visitId);
    expect(after).toMatchObject({ bookedCount: 0, heldCount: 0 });
  });

  it('holds capacity idempotently, rejects oversell, expires, releases, and confirms', async () => {
    const { service, store } = serviceFor();
    saveSchedule(store, { capacity: 1 });
    const visit = (await service.listVisits(request(), vendorId, { limit: 1 })).items[0];
    const first = await service.createHold(customerRequest(), {
      vendorId,
      visitId: visit.visitId,
      units: 1,
      idempotencyKey: 'hold-1',
    });
    const replay = await service.createHold(customerRequest(), {
      vendorId,
      visitId: visit.visitId,
      units: 1,
      idempotencyKey: 'hold-1',
    });
    expect(replay.holdId).toBe(first.holdId);
    await expect(service.createHold(customerRequest('customer-2'), {
      vendorId,
      visitId: visit.visitId,
      units: 1,
      idempotencyKey: 'hold-2',
    })).rejects.toBeInstanceOf(ConflictError);
    const afterHold = await store.getVisit(vendorId, visit.visitId);
    expect(afterHold?.heldCount).toBe(1);
    expect(afterHold?.available ?? afterHold!.capacity - afterHold!.bookedCount - afterHold!.heldCount).toBe(0);

    const released = await service.releaseHold(customerRequest(), first.holdId);
    expect(released.status).toBe('released');
    expect((await store.getVisit(vendorId, visit.visitId))?.heldCount).toBe(0);

    const held = await service.createHold(customerRequest(), {
      vendorId,
      visitId: visit.visitId,
      units: 1,
      idempotencyKey: 'hold-3',
    });
    const confirmed = await service.confirmHold({ holdId: held.holdId, bookingId: 'booking-9' });
    expect(confirmed.hold.status).toBe('consumed');
    expect(confirmed.visit.bookedCount).toBe(1);
    expect(confirmed.visit.heldCount).toBe(0);
    const again = await service.confirmHold({ holdId: held.holdId, bookingId: 'booking-9' });
    expect(again.hold.bookingId).toBe('booking-9');
  });

  it('expires an active visit hold and restores capacity without relying on TTL deletes', async () => {
    const start = new Date('2026-10-24T08:00:00.000Z');
    let clock = start;
    const store = new MemoryCommunityVisitStore();
    const service = new CommunityVisitsService(
      store,
      { resolve: async () => actor() },
      () => clock,
      emptyHolidays as never,
      60,
    );
    saveSchedule(store, { capacity: 1 });
    const visit = (await service.listVisits(request(), vendorId, { limit: 1 })).items[0];
    const hold = await service.createHold(customerRequest(), {
      vendorId,
      visitId: visit.visitId,
      units: 1,
      idempotencyKey: 'exp-hold',
    });
    clock = new Date(start.getTime() + 120_000);
    const result = await service.expireDueHolds(clock);
    expect(result.expired).toBe(1);
    expect((await store.getHold(hold.holdId))?.status).toBe('expired');
    expect((await store.getVisit(vendorId, visit.visitId))?.heldCount).toBe(0);
  });

  it('excludes cancelled visits and holidays from customer availability', async () => {
    const holidays = {
      listVendorHolidays: async () => [{ date: '2026-10-27', holidayId: 'h1', vendorId, PK: '', SK: '', entityType: 'Holiday' as const, createdAt: '', updatedAt: '' }],
    };
    const store = new MemoryCommunityVisitStore();
    const service = new CommunityVisitsService(
      store,
      { resolve: async () => actor() },
      () => now,
      holidays as never,
    );
    saveSchedule(store);
    const visit = (await service.listVisits(request(), vendorId, { fromDate: '2026-10-26', toDate: '2026-10-31', limit: 20 })).items
      .find((item) => item.date === '2026-10-26');
    expect(visit).toBeDefined();
    const stored = await store.getVisit(vendorId, visit!.visitId);
    await store.replaceVisit({ ...stored!, status: 'cancelled', version: stored!.version + 1 }, stored!.version);
    const bookableWhileCancelled = await service.listBookableOccurrences(customerRequest(), {
      communityId,
      fromDate: '2026-10-26',
      toDate: '2026-10-26',
      vendorId,
    });
    expect(bookableWhileCancelled.items).toEqual([]);
    const holidayHidden = await service.listBookableOccurrences(customerRequest(), {
      communityId,
      fromDate: '2026-10-27',
      toDate: '2026-10-27',
      vendorId,
    });
    expect(holidayHidden.items).toEqual([]);
  });

  it('withdraws future empty occurrences once a schedule is inactive', async () => {
    const { service, store } = serviceFor();
    saveSchedule(store);
    expect((await service.listVisits(request(), vendorId, { limit: 50 })).items.length).toBeGreaterThan(0);
    saveSchedule(store, { active: false, version: 2 });
    const after = await service.listVisits(request(), vendorId, { limit: 50 });
    expect(after.items.every((visit) => visit.status === 'cancelled')).toBe(true);
  });
});
