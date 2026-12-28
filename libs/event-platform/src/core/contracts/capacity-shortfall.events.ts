import { z } from 'zod';

import { defineEvent } from '../schema/define-event';
import { registerEventDefinition } from '../../governance/event-registry';

export const CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE = 'CapacityShortfallDetected' as const;
export const CAPACITY_SHORTFALL_EVENT_VERSION = '1.0.0' as const;
export const CAPACITY_SHORTFALL_EVENT_SOURCE = 'availability-service' as const;

/**
 * A team can no longer serve every paid or reserved visit it holds on one date. New sales
 * on that date are already blocked and existing visits are kept; an operator must act.
 */
export const CapacityShortfallDetectedPayloadSchema = z
  .object({
    conflictId: z.string().min(1),
    capacityPoolId: z.string().min(1),
    vendorId: z.string().min(1),
    communityId: z.string().min(1),
    teamId: z.string().min(1),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    shortfallMinutes: z.number().int().positive(),
    affectedVisits: z.number().int().min(0),
    detectedAt: z.string().datetime(),
  })
  .strict();

export type CapacityShortfallDetectedPayload = z.infer<typeof CapacityShortfallDetectedPayloadSchema>;

export const CapacityShortfallDetectedEvent = defineEvent(CapacityShortfallDetectedPayloadSchema.clone(), {
  eventType: CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE,
  eventVersion: CAPACITY_SHORTFALL_EVENT_VERSION,
  source: CAPACITY_SHORTFALL_EVENT_SOURCE,
  transport: 'eventbridge',
});

/** One key per detected amount: retries of the same shortfall collapse, a changed one is a new event. */
export function capacityShortfallIdempotencyKey(conflictId: string, detectedAt: string, shortfallMinutes: number): string {
  return `${CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE}:${conflictId}:${detectedAt}:${shortfallMinutes}`;
}

registerEventDefinition({
  eventType: CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE,
  eventVersion: CAPACITY_SHORTFALL_EVENT_VERSION,
  source: CAPACITY_SHORTFALL_EVENT_SOURCE,
  transport: 'eventbridge',
  classification: 'domain',
  ownerTeam: 'availability',
  compatibility: 'strict',
});
