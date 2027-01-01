import { ENTITY_TYPE, STORED_SLOT_STATUS } from '../domain/constants';
import { AvailabilityKeyBuilder } from '../domain/keys';
import { SlotItem, SlotLookupItem, WorkingHoursItem } from '../types/records';
import { MemoryDynamo } from './memory-dynamo.test-helper';

const VENDOR = 'vendor-1';
const BRANCH = 'branch-1';
const TIMEZONE = 'Asia/Kolkata';
const SEEDED_AT = '2026-10-01T00:00:00.000Z';

function put(memory: MemoryDynamo, item: object): void {
  memory.put({ Item: item });
}

function clock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Stores the branch's Monday opening hours. */
export function seedMondayHours(memory: MemoryDynamo, closeTime: string): void {
  const hours: WorkingHoursItem = {
    PK: AvailabilityKeyBuilder.schedulePk(VENDOR, BRANCH),
    SK: AvailabilityKeyBuilder.scheduleSk(),
    entityType: ENTITY_TYPE.WORKING_HOURS,
    vendorId: VENDOR,
    branchId: BRANCH,
    ownerUserId: 'owner-1',
    timezone: TIMEZONE,
    hours: [{ dayOfWeek: 'MON', closed: false, openTime: '09:00', closeTime }],
    createdAt: SEEDED_AT,
    updatedAt: SEEDED_AT,
  };
  put(memory, hours);
}

/** Stores a day of back-to-back slots from 09:00 until closing time, and returns their ids. */
export function seedSlots(memory: MemoryDynamo, input: {
  closeTime: string;
  duration: number;
  capacity: number;
  date?: string;
  serviceIds?: string[];
  vehicleTypeIds?: string[];
}): string[] {
  const date = input.date ?? '2026-10-12';
  const close = Number(input.closeTime.slice(0, 2)) * 60 + Number(input.closeTime.slice(3));
  const ids: string[] = [];
  for (let start = 9 * 60; start + input.duration <= close; start += input.duration) {
    const startTime = clock(start);
    const slotId = `slot_${date}_${startTime.replace(':', '')}`;
    const PK = AvailabilityKeyBuilder.dailyPk(VENDOR, BRANCH, date);
    const SK = AvailabilityKeyBuilder.slotSk(startTime, slotId);
    const slot: SlotItem = {
      PK,
      SK,
      entityType: ENTITY_TYPE.SLOT,
      slotId,
      vendorId: VENDOR,
      branchId: BRANCH,
      date,
      startTime,
      endTime: clock(start + input.duration),
      timezone: TIMEZONE,
      durationMinutes: input.duration,
      capacity: input.capacity,
      heldCount: 0,
      bookedCount: 0,
      availableCount: input.capacity,
      status: STORED_SLOT_STATUS.AVAILABLE,
      serviceIds: input.serviceIds ?? [],
      vehicleTypeIds: input.vehicleTypeIds ?? [],
      createdAt: SEEDED_AT,
      updatedAt: SEEDED_AT,
    };
    const lookup: SlotLookupItem = {
      PK: AvailabilityKeyBuilder.slotLookupPk(slotId),
      SK: 'META',
      entityType: ENTITY_TYPE.SLOT_LOOKUP,
      slotId,
      vendorId: VENDOR,
      branchId: BRANCH,
      date,
      canonicalPk: PK,
      canonicalSk: SK,
      createdAt: SEEDED_AT,
    };
    put(memory, slot);
    put(memory, lookup);
    ids.push(slotId);
  }
  return ids;
}
