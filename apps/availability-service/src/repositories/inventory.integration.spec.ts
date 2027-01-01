jest.mock('../configs/env.config', () => ({
  env: {
    DYNAMODB_TABLE_NAME: 'availability-test',
    SERVICE_NAME: 'availability-service',
    LOG_LEVEL: 'silent',
    EVENT_BUS_NAME: '',
    SLOT_HOLD_TTL_SECONDS: 600,
    EXPIRY_LOOKBACK_HOURS: 48,
  },
}));

import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { LambdaRequest } from '@api-hub/utils';

import { setVendorMembershipResolverForTests } from '../auth/vendor-membership.client';
import { seedMondayHours, seedSlots } from './inventory-seed.test-helper';
import { MemoryDynamo } from './memory-dynamo.test-helper';
import { SlotsService } from '../services/slots.service';
import { HoldsService } from '../services/holds.service';
import { AllocationsService } from '../services/allocations.service';
import { AvailabilityRepository } from './availability.repository';
import { SlotsRepository } from './slots.repository';
import { HoldsRepository } from './holds.repository';
import { HolidaysRepository } from './holidays.repository';
import { AllocationsRepository } from './allocations.repository';
import { AvailabilityErrors } from '../errors';

const ddbMock = mockClient(DynamoDBDocumentClient);
const memory = new MemoryDynamo();

function installMemory(): void {
  ddbMock.reset();
  memory.reset();
  ddbMock.on(GetCommand).callsFake(async (input) => {
    return memory.exclusive(() => ({ Item: memory.get(input.Key as { PK: string; SK: string }) }));
  });
  ddbMock.on(PutCommand).callsFake(async (input) => {
    await memory.exclusive(() => memory.put(input as unknown as Record<string, unknown>));
    return {};
  });
  ddbMock.on(QueryCommand).callsFake(async (input) => {
    return memory.exclusive(() => memory.query(input as unknown as Record<string, unknown>));
  });
  ddbMock.on(TransactWriteCommand).callsFake(async (input) => {
    await memory.exclusive(() =>
      memory.transact(input as { TransactItems?: Array<Record<string, Record<string, unknown>>> }),
    );
    return {};
  });
}

function request(partial: {
  userId: string;
  roles?: string[];
  vendorId?: string;
  params?: Record<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
}): LambdaRequest {
  return {
    pathParameters: partial.vendorId ? { vendorId: partial.vendorId } : {},
    params: {
      ...(partial.vendorId ? { vendorId: partial.vendorId } : {}),
      ...(partial.params ?? {}),
    },
    body: partial.body,
    event: {
      headers: partial.headers ?? {},
      queryStringParameters: partial.params ?? null,
    },
    context: {
      authContext: {
        identityId: 'identity',
        userId: partial.userId,
        roles: partial.roles ?? ['vendor'],
        permissions: [],
        claims: {},
      },
      userContext: { userId: partial.userId, roles: partial.roles ?? ['vendor'] },
    },
  } as unknown as LambdaRequest;
}

describe('availability persistence', () => {
  const schedules = new AvailabilityRepository();
  const slotsRepo = new SlotsRepository();
  const holdsRepo = new HoldsRepository();
  const holidaysRepo = new HolidaysRepository();
  const allocationsRepo = new AllocationsRepository();
  const fixedNow = new Date('2026-10-12T03:00:00.000Z');
  const slots = new SlotsService(slotsRepo, schedules, holidaysRepo, () => fixedNow);
  const holds = new HoldsService(
    holdsRepo,
    slotsRepo,
    schedules,
    holidaysRepo,
    allocationsRepo,
    () => fixedNow,
    600,
  );
  const allocations = new AllocationsService(allocationsRepo, slotsRepo, holds, () => fixedNow);

  beforeEach(() => {
    installMemory();
    setVendorMembershipResolverForTests({
      resolve: async (userId) => (userId === 'owner-1'
        ? { role: 'owner', vendorId: 'vendor-1', active: true }
        : { role: 'owner', vendorId: 'vendor-2', active: true }),
    });
  });

  afterAll(() => setVendorMembershipResolverForTests(undefined));

  it('lets only one of two concurrent holds take the last unit', async () => {
    seedMondayHours(memory, '11:00');
    const [slotId] = seedSlots(memory, { closeTime: '11:00', duration: 120, capacity: 1 });
    const results = await Promise.allSettled([
      holds.postslotholds(
        request({
          userId: 'customer-1',
          roles: ['customer'],
          headers: { 'Idempotency-Key': 'a' },
          body: { slotId },
        }),
      ),
      holds.postslotholds(
        request({
          userId: 'customer-2',
          roles: ['customer'],
          headers: { 'Idempotency-Key': 'b' },
          body: { slotId },
        }),
      ),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(AvailabilityErrors.capacityExceeded().constructor);
    expect((rejected[0] as PromiseRejectedResult).reason.code).toBe('CAPACITY_EXCEEDED');

    const stored = memory.dump().find((item) => item.slotId === slotId && item.entityType === 'Slot');
    expect(stored?.heldCount).toBe(1);
    expect(stored?.bookedCount).toBe(0);
    const activeHolds = memory.dump().filter((item) => item.entityType === 'SlotHold' && item.status === 'active');
    expect(activeHolds).toHaveLength(1);
    expect(String(activeHolds[0].PK)).toContain('DATE#2026-10-12');
    expect(String(activeHolds[0].GSI1PK)).toMatch(/^HOLD_EXPIRY#/);
  });

  it('lets only one concurrent booking reservation take the final unit without a customer hold', async () => {
    seedMondayHours(memory, '11:00');
    seedSlots(memory, { closeTime: '11:00', duration: 60, capacity: 1, serviceIds: ['haircut'], vehicleTypeIds: ['sedan'] });
    const input = {
      customerId: 'customer-1', vendorId: 'vendor-1', branchId: 'branch-1', offeringId: 'haircut',
      vehicleType: 'sedan', date: '2026-10-12', startTime: '09:00', timezone: 'Asia/Kolkata', durationMinutes: 45,
    };
    const results = await Promise.allSettled([
      allocations.reserveBooking({ ...input, bookingId: 'booking-1' }),
      allocations.reserveBooking({ ...input, customerId: 'customer-2', bookingId: 'booking-2' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const storedSlot = memory.dump().find((item) => item.entityType === 'Slot' && item.slotId);
    expect(storedSlot?.bookedCount).toBe(1);
    expect(memory.dump().filter((item) => item.entityType === 'SlotAllocation')).toHaveLength(1);
  });

  it('releases, consumes, and cancels without driving counters negative', async () => {
    seedMondayHours(memory, '11:00');
    const [slotId] = seedSlots(memory, { closeTime: '11:00', duration: 120, capacity: 2 });
    const hold = await holds.postslotholds(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        headers: { 'Idempotency-Key': 'once' },
        body: { slotId },
      }),
    );
    const again = await holds.postslotholds(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        headers: { 'Idempotency-Key': 'once' },
        body: { slotId },
      }),
    );
    expect(again.holdId).toBe(hold.holdId);

    await holds.deleteslothold(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        params: { holdId: hold.holdId },
      }),
    );
    const releasedAgain = await holds.deleteslothold(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        params: { holdId: hold.holdId },
      }),
    );
    expect(releasedAgain.status).toBe('released');
    expect(memory.dump().find((item) => item.entityType === 'Slot' && item.slotId === slotId)?.heldCount).toBe(0);

    const next = await holds.postslotholds(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        headers: { 'Idempotency-Key': 'book' },
        body: { slotId },
      }),
    );
    await expect(
      allocations.consumeHold({ holdId: next.holdId, bookingId: 'booking-1', customerId: 'customer-2' }),
    ).rejects.toMatchObject({ statusCode: 403 });
    const consumed = await allocations.consumeHold({
      holdId: next.holdId,
      bookingId: 'booking-1',
      customerId: 'customer-1',
    });
    expect(consumed.allocation.status).toBe('confirmed');
    expect(consumed.reservation).toMatchObject({
      holdId: next.holdId,
      slotId,
      vendorId: 'vendor-1',
      branchId: 'branch-1',
      customerId: 'customer-1',
      date: '2026-10-12',
    });
    expect(consumed.reservation).toEqual(expect.objectContaining({
      startTime: expect.any(String),
      endTime: expect.any(String),
      timezone: expect.any(String),
      durationMinutes: expect.any(Number),
    }));
    const replayed = await allocations.consumeHold({ holdId: next.holdId, bookingId: 'booking-1' });
    expect(replayed.reservation).toEqual(consumed.reservation);
    await expect(
      allocations.consumeHold({ holdId: next.holdId, bookingId: 'booking-2' }),
    ).rejects.toMatchObject({ code: 'HOLD_ALREADY_CONSUMED' });

    const slotAfterBook = memory.dump().find((item) => item.entityType === 'Slot' && item.slotId === slotId);
    expect(slotAfterBook?.heldCount).toBe(0);
    expect(slotAfterBook?.bookedCount).toBe(1);

    await allocations.releaseByBooking({ bookingId: 'booking-1' });
    await allocations.releaseByBooking({ bookingId: 'booking-1' });
    const slotAfterCancel = memory.dump().find((item) => item.entityType === 'Slot' && item.slotId === slotId);
    expect(slotAfterCancel?.bookedCount).toBe(0);
    expect(memory.dump().find((item) => item.entityType === 'AllocationLookup')?.status).toBe('released');
  });

  it('expires an active hold through the hour-bucket query and restores capacity', async () => {
    seedMondayHours(memory, '11:00');
    const [slotId] = seedSlots(memory, { closeTime: '11:00', duration: 120, capacity: 1 });
    const early = new HoldsService(
      holdsRepo,
      slotsRepo,
      schedules,
      holidaysRepo,
      allocationsRepo,
      () => new Date('2026-10-12T02:00:00.000Z'),
      60,
    );
    const hold = await early.postslotholds(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        headers: { 'Idempotency-Key': 'expire-me' },
        body: { slotId },
      }),
    );
    const later = new HoldsService(
      holdsRepo,
      slotsRepo,
      schedules,
      holidaysRepo,
      allocationsRepo,
      () => new Date('2026-10-12T03:30:00.000Z'),
      60,
    );
    const result = await later.expireDue(new Date('2026-10-12T03:30:00.000Z'));
    expect(result.expired).toBe(1);
    const storedHold = memory.dump().find((item) => item.holdId === hold.holdId && item.entityType === 'SlotHold');
    expect(storedHold?.status).toBe('expired');
    expect(storedHold?.GSI1PK).toBeUndefined();
    expect(
      memory.dump().find((item) => item.entityType === 'Slot' && item.slotId === slotId)?.heldCount,
    ).toBe(0);

    await expect(
      later.consume({ holdId: hold.holdId, bookingId: 'booking-9' }),
    ).rejects.toMatchObject({ code: 'HOLD_EXPIRED' });
  });

  it('hides holiday dates and unknown service eligibility from bookable results', async () => {
    seedMondayHours(memory, '11:00');
    seedSlots(memory, { closeTime: '11:00', duration: 60, capacity: 1, serviceIds: ['haircut'] });
    jest.spyOn(holidaysRepo, 'listVendorHolidays').mockResolvedValue([{ date: '2026-10-19' } as never]);
    seedSlots(memory, { closeTime: '11:00', duration: 60, capacity: 1, serviceIds: ['haircut'], date: '2026-10-19' });

    const bookable = await slots.getslots(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        vendorId: 'vendor-1',
        params: { branchId: 'branch-1', date: '2026-10-12', serviceId: 'color' },
      }),
    );
    expect(bookable.items).toEqual([]);

    const visible = await slots.getslots(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        vendorId: 'vendor-1',
        params: { branchId: 'branch-1', date: '2026-10-12', serviceId: 'haircut' },
      }),
    );
    expect(visible.items.length).toBeGreaterThan(0);
    expect(visible.items.every((item) => item.status === 'available')).toBe(true);

    const holiday = await slots.getslots(
      request({
        userId: 'customer-1',
        roles: ['customer'],
        vendorId: 'vendor-1',
        params: { branchId: 'branch-1', date: '2026-10-19', serviceId: 'haircut' },
      }),
    );
    expect(holiday.items).toEqual([]);
  });
});
