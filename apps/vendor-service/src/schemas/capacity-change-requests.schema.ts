import { EventSchemaError } from '@api-hub/middleware';
import { z } from 'zod';

import { COVERAGE_DECISIONS } from '../domain/capacity-change';
import { CapacityTermsSchema } from './capacity-proposals.schema';

/** Every field optional; timezone, unit and crewCount cannot change on a commitment. */
export const CapacityTermsChangeSchema = CapacityTermsSchema
  .omit({ capacityUnit: true, timezone: true, crewCount: true, capacityMode: true, visitWindowId: true })
  .extend({
    breakIntervals: CapacityTermsSchema.shape.breakIntervals.removeDefault().optional(),
  })
  .partial()
  .strict();

export const CreateCapacityChangeRequestSchema = z.object({
  commitmentId: z.string().trim().min(1).max(128),
  /** Legacy sales cap. Omit to keep the current quantity. */
  requestedQuantity: z.number().int().min(0).max(1000).optional(),
  /** Crew-minute commitments: crews, hours, days, exceptions, offerings, buffer. */
  requestedTerms: CapacityTermsChangeSchema.optional(),
  /** Crew-minute commitments: new effectiveTo (extend or shorten validity). */
  /** null = until discontinued (workforce-based commitments only). */
  requestedEffectiveTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  cancel: z.literal(true).optional(),
  reason: z.string().trim().min(3).max(1000),
}).strict().superRefine((value, ctx) => {
  const changes = [value.requestedQuantity, value.requestedTerms, value.requestedEffectiveTo]
    .filter((item) => item !== undefined).length;
  if (value.cancel && changes > 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cancel'], message: 'cancel cannot be combined with other changes' });
  }
  if (!value.cancel && changes === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['requestedQuantity'],
      message: 'Request a quantity, terms or validity change, or cancel',
    });
  }
});

export const ApproveCapacityChangeSchema = z.object({
  replacementCoverageDecision: z.object({
    decision: z.enum(COVERAGE_DECISIONS),
    note: z.string().trim().min(1).max(1000).optional(),
  }).strict().optional(),
  note: z.string().trim().min(1).max(1000).optional(),
}).strict();

export const RejectCapacityChangeSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
}).strict();

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
}
