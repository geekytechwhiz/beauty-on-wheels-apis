import { z } from 'zod';

import { registerEventDefinition } from '../../governance/event-registry';
import { defineEvent } from '../schema/define-event';

export const STAFF_AVAILABILITY_EVENT_SOURCE = 'availability-service' as const;
export const STAFF_AVAILABILITY_EVENT_VERSION = '1.0.0' as const;
export const STAFF_AVAILABILITY_CHANGED_EVENT_TYPE = 'StaffAvailability.Changed' as const;

/** A staff member declared or changed one working day. The reason and note are private and stay in Availability. */
export const StaffAvailabilityChangedPayloadSchema = z
  .object({
    vendorId: z.string().min(1),
    staffId: z.string().min(1),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    status: z.enum(['available', 'unavailable']),
    /** Revision of this staff day after the change. */
    aggregateVersion: z.number().int().positive(),
    occurredAt: z.string().min(1),
  })
  .strict();
export type StaffAvailabilityChangedPayload = z.infer<typeof StaffAvailabilityChangedPayloadSchema>;

const meta = {
  eventType: STAFF_AVAILABILITY_CHANGED_EVENT_TYPE,
  eventVersion: STAFF_AVAILABILITY_EVENT_VERSION,
  source: STAFF_AVAILABILITY_EVENT_SOURCE,
  transport: 'eventbridge' as const,
};

export const StaffAvailabilityChangedEvent = defineEvent(StaffAvailabilityChangedPayloadSchema, meta);

registerEventDefinition({ ...meta, classification: 'domain', ownerTeam: 'availability', compatibility: 'strict' });
