import { ConflictError, LambdaRequest } from '@api-hub/utils';

import { DatedCommunityVisitRecord, MemoryCommunityVisitStore } from '../repositories/community-visits.repository';
import { CommunityVisitsService } from './community-visits.service';
import { LegacyCapacityClosedError } from '../capacity-inventory/services/legacy-sales-guard';

const vendorId = 'vendor-1';
const communityId = 'community-ivy';
const now = new Date('2026-10-24T08:00:00.000Z');

const emptyHolidays = { listVendorHolidays: async () => [] };

function serviceFor() {
  const store = new MemoryCommunityVisitStore();
  const service = new CommunityVisitsService(
    store,
    () => now,
    emptyHolidays as never,
  );
  return { store, service };
}

function customerRequest(userId = 'customer-1'): LambdaRequest {
  return { context: { authContext: { userId }, userContext: { userId } } } as LambdaRequest;
}

function seedVisit(store: MemoryCommunityVisitStore, overrides: Partial<DatedCommunityVisitRecord> = {}): DatedCommunityVisitRecord {
  const date = overrides.date ?? '2026-10-26';
  const visit: DatedCommunityVisitRecord = {
    visitId: `vst_${date}`,
    scheduleId: 'cvr_morning',
    vendorId,
    communityId,
    communityName: 'Ivy League',
    locality: 'Kakkanad',
    city: 'Kochi',
    timezone: 'Asia/Kolkata',
    date,
    startTime: '05:00',
    endTime: '09:00',
    startAt: new Date(`${date}T05:00:00+05:30`).toISOString(),
    endAt: new Date(`${date}T09:00:00+05:30`).toISOString(),
    overnight: false,
    capacity: 8,
    bookedCount: 0,
    heldCount: 0,
    status: 'scheduled',
    oneOff: false,
    exception: false,
    bookingCutoffMinutes: 120,
    version: 1,
    assignedStaffIds: [],
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    ...overrides,
  };
  store.visits.set(`${vendorId}#${visit.visitId}`, visit);
  return visit;
}

describe('community visit service', () => {
  it('lists bookable community occurrences by community and date range with optional vendor filter', async () => {
    const { service, store } = serviceFor();
    seedVisit(store);
    seedVisit(store, { date: '2026-10-27' });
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
    const visit = seedVisit(store);
    const closed = { assertLegacySalesOpen: jest.fn().mockRejectedValue(new LegacyCapacityClosedError('closed', { scopeId: 'scope-1' })) };
    const service = new CommunityVisitsService(store, () => now, emptyHolidays as never, 600, closed);
    await expect(service.createHold(customerRequest(), { vendorId, visitId: visit.visitId, units: 1, idempotencyKey: 'hold-closed' }))
      .rejects.toMatchObject({ code: 'LEGACY_CAPACITY_CLOSED', statusCode: 409 });
    expect(closed.assertLegacySalesOpen).toHaveBeenCalledWith({ vendorId, communityId });
    const after = await store.getVisit(vendorId, visit.visitId);
    expect(after).toMatchObject({ bookedCount: 0, heldCount: 0 });
  });

  it('holds capacity idempotently, rejects oversell, expires, releases, and confirms', async () => {
    const { service, store } = serviceFor();
    const visit = seedVisit(store, { capacity: 1 });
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
      () => clock,
      emptyHolidays as never,
      60,
    );
    const visit = seedVisit(store, { capacity: 1 });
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
      () => now,
      holidays as never,
    );
    seedVisit(store, { status: 'cancelled' });
    seedVisit(store, { date: '2026-10-27' });
    seedVisit(store, { date: '2026-10-28' });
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
    const open = await service.listBookableOccurrences(customerRequest(), {
      communityId,
      fromDate: '2026-10-26',
      toDate: '2026-10-31',
      vendorId,
    });
    expect(open.items.map((item) => item.date)).toEqual(['2026-10-28']);
  });

});
