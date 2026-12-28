import { z } from 'zod';

import { defineEvent } from '../schema/define-event';
import { registerEventDefinition } from '../../governance/event-registry';

/**
 * Crew-minute operational supply committed by a vendor (Vendor Service is authoritative).
 *
 * Every payload is a complete, immutable snapshot of one commitment version, so a
 * consumer can rebuild supply from any single event. Consumers must:
 * - dedupe on `eventId` (stable per commitmentId + commitmentVersion), and
 * - ignore an event whose `commitmentVersion` is not greater than the version already applied.
 */
export const VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE = 'VendorCommitmentActivated' as const;
export const VENDOR_COMMITMENT_UPDATED_EVENT_TYPE = 'VendorCommitmentUpdated' as const;
export const VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE = 'VendorCommitmentCancelled' as const;

export type VendorCommitmentEventType =
  | typeof VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE
  | typeof VENDOR_COMMITMENT_UPDATED_EVENT_TYPE
  | typeof VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE;

export const VENDOR_COMMITMENT_EVENT_VERSION = '1.0.0' as const;
export const VENDOR_COMMITMENT_EVENT_SOURCE = 'vendor-service' as const;

const dayOfWeek = z.enum([
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const interval = z.object({ startTime: time, endTime: time }).strict();

/** `effectiveTo` of supply that runs until it is suspended or terminated. */
export const OPEN_ENDED_SUPPLY_DATE = '9999-12-31' as const;

export const WORKFORCE_BASED_CAPACITY = 'WORKFORCE_BASED' as const;

/** Upper bound on effective-dated memberships carried by one supply snapshot. */
export const MAX_WORKFORCE_MEMBERS = 100;

/**
 * Workforce behind a WORKFORCE_BASED commitment. Present = every eligible member is an
 * independent worker with their own productive budget; absent = the crew works as one unit.
 * Commitments of the same team in the same pool draw on the same members, so a consumer must
 * count each member's minutes once per date however many commitments list them.
 */
export const CommitmentWorkforceSchema = z
  .object({
    capacityMode: z.literal(WORKFORCE_BASED_CAPACITY),
    coverageId: z.string().min(1),
    teamId: z.string().min(1),
    /** Commercial ceiling of this commitment. Null = limited by operational capacity only. */
    maxVisitsPerDay: z.number().int().min(1).nullable(),
    members: z
      .array(
        z
          .object({
            memberId: z.string().min(1).regex(/^[^#~]+$/),
            effectiveFrom: date,
            /** Last civil date of the membership; null = until changed. */
            effectiveTo: date.nullable(),
            /** Absent = available for the whole service window on every served day. */
            workingDays: z.array(dayOfWeek).optional(),
            workingIntervals: z.array(interval).optional(),
            breakIntervals: z.array(interval).optional(),
            /** Offerings the member may deliver. Absent = every offering of the commitment. */
            offeringIds: z.array(z.string().min(1)).optional(),
          })
          .strict(),
      )
      .max(MAX_WORKFORCE_MEMBERS),
  })
  .strict();

export type CommitmentWorkforce = z.infer<typeof CommitmentWorkforceSchema>;

export const VendorCommitmentSupplySchema = z
  .object({
    commitmentId: z.string().min(1),
    commitmentVersion: z.number().int().min(1),
    schemaVersion: z.literal(2),
    vendorId: z.string().min(1),
    communityId: z.string().min(1),
    proposalId: z.string().min(1),
    capacityPoolId: z.string().min(1),
    status: z.string().min(1),
    salesBlocked: z.boolean(),
    capacityUnit: z.literal('crewMinutes'),
    timezone: z.string().min(1),
    effectiveFrom: date,
    effectiveTo: date,
    crewIds: z.array(z.string().min(1)).min(1),
    workingDays: z.array(dayOfWeek).min(1),
    workingIntervals: z.array(interval).min(1),
    breakIntervals: z.array(interval),
    crewSchedules: z.array(
      z
        .object({
          crewId: z.string().min(1),
          workingDays: z.array(dayOfWeek).optional(),
          workingIntervals: z.array(interval).optional(),
          breakIntervals: z.array(interval).optional(),
        })
        .strict(),
    ),
    exceptions: z.array(
      z
        .object({
          date,
          workingIntervals: z.array(interval),
          breakIntervals: z.array(interval).optional(),
          crewIds: z.array(z.string().min(1)).optional(),
          note: z.string().optional(),
        })
        .strict(),
    ),
    primaryOfferingId: z.string().min(1),
    supportedOfferingIds: z.array(z.string().min(1)).min(1),
    operationalBufferPercent: z.number().int().min(0).max(100),
    capacitySummary: z
      .object({
        capacityUnit: z.literal('crewMinutes'),
        crewCount: z.number().int().min(1),
        /** Only working weekdays are present. */
        productiveCrewMinutesByDay: z.partialRecord(dayOfWeek, z.number().int().min(0)),
        peakDailyProductiveCrewMinutes: z.number().int().min(0),
        totalProductiveCrewMinutes: z.number().int().min(0),
        serviceDayCount: z.number().int().min(0),
        operationalBufferPercent: z.number().int().min(0).max(100),
        advisorySellableCrewMinutes: z.number().int().min(0),
      })
      .strict(),
    legacy: z
      .object({
        quantity: z.number().int().min(0),
        dailyWindow: interval,
        daysOfWeek: z.array(dayOfWeek),
      })
      .strict(),
    workforce: CommitmentWorkforceSchema.optional(),
  })
  .strict();

export const VendorCommitmentEventPayloadSchema = VendorCommitmentSupplySchema.extend({
  previousCommitmentVersion: z.number().int().min(1).nullable(),
  changeKinds: z.array(z.string().min(1)),
  changeRequestId: z.string().min(1).optional(),
  actorId: z.string().min(1),
  occurredAt: z.string().datetime(),
}).strict();

export type VendorCommitmentSupply = z.infer<typeof VendorCommitmentSupplySchema>;
export type VendorCommitmentEventPayload = z.infer<typeof VendorCommitmentEventPayloadSchema>;

// defineEvent attaches metadata to the schema object, so each event needs its own instance.

export const VendorCommitmentActivatedEvent = defineEvent(VendorCommitmentEventPayloadSchema.clone(), {
  eventType: VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE,
  eventVersion: VENDOR_COMMITMENT_EVENT_VERSION,
  source: VENDOR_COMMITMENT_EVENT_SOURCE,
  transport: 'eventbridge',
});

export const VendorCommitmentUpdatedEvent = defineEvent(VendorCommitmentEventPayloadSchema.clone(), {
  eventType: VENDOR_COMMITMENT_UPDATED_EVENT_TYPE,
  eventVersion: VENDOR_COMMITMENT_EVENT_VERSION,
  source: VENDOR_COMMITMENT_EVENT_SOURCE,
  transport: 'eventbridge',
});

export const VendorCommitmentCancelledEvent = defineEvent(VendorCommitmentEventPayloadSchema.clone(), {
  eventType: VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE,
  eventVersion: VENDOR_COMMITMENT_EVENT_VERSION,
  source: VENDOR_COMMITMENT_EVENT_SOURCE,
  transport: 'eventbridge',
});

export const VENDOR_COMMITMENT_EVENTS = {
  [VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE]: VendorCommitmentActivatedEvent,
  [VENDOR_COMMITMENT_UPDATED_EVENT_TYPE]: VendorCommitmentUpdatedEvent,
  [VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE]: VendorCommitmentCancelledEvent,
} as const;

/** One key per commitment version: redelivery and outbox replays collapse onto it. */
export function vendorCommitmentIdempotencyKey(commitmentId: string, commitmentVersion: number): string {
  return `VendorCommitment:${commitmentId}:${commitmentVersion}`;
}

for (const eventType of Object.keys(VENDOR_COMMITMENT_EVENTS)) {
  registerEventDefinition({
    eventType,
    eventVersion: VENDOR_COMMITMENT_EVENT_VERSION,
    source: VENDOR_COMMITMENT_EVENT_SOURCE,
    transport: 'eventbridge',
    classification: 'domain',
    ownerTeam: 'vendor',
    compatibility: 'strict',
  });
}
