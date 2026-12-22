import type { VendorCommitmentEventPayload, VendorCommitmentSupply } from '@api-hub/event-platform';

import { loadCapacityInventoryConfig, type CapacityInventoryConfig } from '../config';
import type { Clock } from '../services/capacity-generation.service';

export class FakeClock implements Clock {
  private current: number;

  constructor(iso: string) {
    this.current = Date.parse(iso);
  }

  now(): Date {
    return new Date(this.current);
  }

  set(iso: string): void {
    this.current = Date.parse(iso);
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

export function buildSupply(overrides: Partial<VendorCommitmentSupply> = {}): VendorCommitmentSupply {
  const base: VendorCommitmentSupply = {
    commitmentId: 'commitment-1',
    commitmentVersion: 1,
    schemaVersion: 2,
    vendorId: 'vendor-1',
    communityId: 'community-1',
    proposalId: 'proposal-1',
    capacityPoolId: 'pool-1',
    status: 'ACTIVE',
    salesBlocked: false,
    capacityUnit: 'crewMinutes',
    timezone: 'Asia/Kolkata',
    effectiveFrom: '2027-01-01',
    effectiveTo: '2027-12-31',
    crewIds: ['crew-a'],
    workingDays: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY'],
    workingIntervals: [{ startTime: '09:00', endTime: '17:00' }],
    breakIntervals: [{ startTime: '13:00', endTime: '14:00' }],
    crewSchedules: [],
    exceptions: [],
    primaryOfferingId: 'offering-1',
    supportedOfferingIds: ['offering-1'],
    operationalBufferPercent: 10,
    capacitySummary: {
      capacityUnit: 'crewMinutes',
      crewCount: 1,
      productiveCrewMinutesByDay: { MONDAY: 420 },
      peakDailyProductiveCrewMinutes: 420,
      totalProductiveCrewMinutes: 420,
      serviceDayCount: 1,
      operationalBufferPercent: 10,
      advisorySellableCrewMinutes: 378,
    },
    legacy: {
      quantity: 1,
      dailyWindow: { startTime: '09:00', endTime: '17:00' },
      daysOfWeek: ['MONDAY'],
    },
  };
  return { ...base, ...overrides };
}

export function buildEventPayload(
  supply: VendorCommitmentSupply,
  overrides: Partial<VendorCommitmentEventPayload> = {},
): VendorCommitmentEventPayload {
  return {
    ...supply,
    previousCommitmentVersion: supply.commitmentVersion > 1 ? supply.commitmentVersion - 1 : null,
    changeKinds: [],
    actorId: 'actor-1',
    occurredAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Short horizon keeps store-backed specs fast while still crossing month boundaries. */
export function testConfig(overrides: Partial<CapacityInventoryConfig> = {}): CapacityInventoryConfig {
  return {
    ...loadCapacityInventoryConfig({
      DYNAMODB_TABLE_NAME: process.env.DYNAMODB_TABLE_NAME,
      CAPACITY_INVENTORY_MODE: 'shadow',
      CAPACITY_HORIZON_MONTHS: '1',
      CAPACITY_MAX_FUTURE_START_DAYS: '0',
      VENDOR_CAPACITY_SUPPLY_FUNCTION: 'vendor-supply',
    }),
    ...overrides,
  };
}
