import {
  VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE,
  VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE,
  VENDOR_COMMITMENT_EVENTS,
  VENDOR_COMMITMENT_UPDATED_EVENT_TYPE,
  VendorCommitmentEventPayloadSchema,
  vendorCommitmentIdempotencyKey,
} from './vendor-capacity-commitment.events';
import { getRegisteredEventDefinition } from '../../governance/event-registry';
import { getSchemaMeta } from '../schema/schema-meta';

const interval = { startTime: '09:00', endTime: '18:00' };
const payload = {
  commitmentId: 'cmt_1',
  commitmentVersion: 2,
  schemaVersion: 2,
  vendorId: 'vendor-1',
  communityId: 'com-1',
  proposalId: 'cpr_1',
  capacityPoolId: 'pool_1',
  status: 'ACTIVE',
  salesBlocked: false,
  capacityUnit: 'crewMinutes',
  timezone: 'Asia/Kolkata',
  effectiveFrom: '2026-11-02',
  effectiveTo: '2026-11-15',
  crewIds: ['crew-a'],
  workingDays: ['MONDAY'],
  workingIntervals: [interval],
  breakIntervals: [{ startTime: '13:00', endTime: '14:00' }],
  crewSchedules: [],
  exceptions: [],
  primaryOfferingId: 'pkg_wash',
  supportedOfferingIds: ['pkg_wash'],
  operationalBufferPercent: 0,
  capacitySummary: {
    capacityUnit: 'crewMinutes',
    crewCount: 1,
    productiveCrewMinutesByDay: { MONDAY: 480 },
    peakDailyProductiveCrewMinutes: 480,
    totalProductiveCrewMinutes: 960,
    serviceDayCount: 2,
    operationalBufferPercent: 0,
    advisorySellableCrewMinutes: 960,
  },
  legacy: { quantity: 4, dailyWindow: interval, daysOfWeek: ['MONDAY'] },
  previousCommitmentVersion: 1,
  changeKinds: ['validityExtended'],
  changeRequestId: 'ccr_1',
  actorId: 'admin-1',
  occurredAt: '2026-11-01T08:00:00.000Z',
};

describe('Vendor capacity commitment events', () => {
  it('registers Activated, Updated and Cancelled at 1.0.0 from vendor-service', () => {
    for (const eventType of [
      VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE,
      VENDOR_COMMITMENT_UPDATED_EVENT_TYPE,
      VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE,
    ]) {
      const definition = VENDOR_COMMITMENT_EVENTS[eventType];
      expect(getSchemaMeta(definition)).toMatchObject({ eventType, eventVersion: '1.0.0', source: 'vendor-service' });
      expect(getRegisteredEventDefinition(eventType)).toMatchObject({ transport: 'eventbridge', ownerTeam: 'vendor' });
    }
  });

  it('accepts a full supply snapshot and rejects unknown fields or stored balances', () => {
    expect(() => VendorCommitmentEventPayloadSchema.parse(payload)).not.toThrow();
    expect(() => VendorCommitmentEventPayloadSchema.parse({ ...payload, availableMinutes: 10 })).toThrow();
    expect(() => VendorCommitmentEventPayloadSchema.parse({ ...payload, crewIds: [] })).toThrow();
  });

  it('derives one idempotency key per commitment version', () => {
    expect(vendorCommitmentIdempotencyKey('cmt_1', 2)).toBe('VendorCommitment:cmt_1:2');
  });
});
