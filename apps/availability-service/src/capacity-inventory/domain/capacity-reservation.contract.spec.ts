import {
  CAPACITY_ALLOCATION_STATUS,
  CAPACITY_PAYMENT_ASSOCIATION,
  CAPACITY_PAYMENT_DISPOSITION,
  CAPACITY_RELEASE_REASON,
  CAPACITY_RENEWAL_RELEASE_REASON,
  CAPACITY_RESERVATION_OPERATION,
  CAPACITY_RESERVATION_STATUS,
  CAPACITY_CONTRACT_ERROR,
  type CapacityManifest,
  type CapacityManifestLine,
  type CapacityReservation,
  type CapacityReservationAllocation,
  type CapacityRenewalExtension,
} from '@api-hub/event-platform';

import * as handlers from '../handlers/capacity-reservation-internal';
import type { ReservationView } from '../services/capacity-reservation.service';
import {
  ALLOCATION_STATUS,
  CALLER_RELEASE_REASONS,
  PAYMENT_ASSOCIATION,
  PAYMENT_DISPOSITION,
  RENEWAL_RELEASE_REASON,
  RESERVATION_STATUS,
} from './reservation-constants';
import { CAPACITY_ERROR } from './reservation-errors';
import type { AllocationManifest, AllocationManifestLine, RenewalExtension, ReservationAllocation } from './reservation-records';

// Compile-time: every Availability record must satisfy the shape Booking reads.
const manifestCompatible = (value: AllocationManifest): CapacityManifest => value;
const lineCompatible = (value: AllocationManifestLine): CapacityManifestLine => value;
const reservationCompatible = (value: ReservationView): CapacityReservation => value;
const extensionCompatible = (value: RenewalExtension): CapacityRenewalExtension => value;
const allocationCompatible = (value: ReservationAllocation): CapacityReservationAllocation => value;

describe('Booking ⇄ Availability capacity contract', () => {
  it('uses the same wire values as the shared contract', () => {
    expect(RESERVATION_STATUS).toEqual(CAPACITY_RESERVATION_STATUS);
    expect(ALLOCATION_STATUS).toEqual(CAPACITY_ALLOCATION_STATUS);
    expect(PAYMENT_ASSOCIATION).toEqual(CAPACITY_PAYMENT_ASSOCIATION);
    expect(PAYMENT_DISPOSITION).toEqual(CAPACITY_PAYMENT_DISPOSITION);
    expect(RENEWAL_RELEASE_REASON).toEqual(CAPACITY_RENEWAL_RELEASE_REASON);
    expect([...CALLER_RELEASE_REASONS].sort()).toEqual(Object.values(CAPACITY_RELEASE_REASON).sort());
    for (const code of Object.values(CAPACITY_CONTRACT_ERROR)) {
      expect(Object.values(CAPACITY_ERROR)).toContain(code);
    }
  });

  it('exports a handler for every contract operation', () => {
    for (const operation of Object.values(CAPACITY_RESERVATION_OPERATION)) {
      expect(typeof (handlers as Record<string, unknown>)[operation]).toBe('function');
    }
    expect([manifestCompatible, lineCompatible, reservationCompatible, allocationCompatible, extensionCompatible]).toHaveLength(5);
  });
});
