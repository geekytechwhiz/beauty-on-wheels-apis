import { z } from 'zod';
import { EventSchemaError } from '@api-hub/middleware';

const ChecklistItemSchema = z.object({
  itemId: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(200),
  done: z.literal(true, { message: 'Every checklist item must be done' }),
});

/**
 * Body of the plan visit completion route. Unknown fields (for example a client-supplied
 * completedAt) are dropped rather than rejected, because the server clock is
 * authoritative.
 */
export const CompleteVisitSchema = z.object({
  checklist: z.array(ChecklistItemSchema).min(1).max(50),
  evidenceObjectKeys: z.array(z.string().trim().min(1).max(512)).max(10).optional(),
  photos: z.array(z.object({
    objectKey: z.string().trim().min(1).max(512),
    angle: z.enum(['FRONT', 'REAR', 'DASHBOARD', 'WHEELS']),
    phase: z.enum(['BEFORE', 'AFTER']),
    caption: z.string().trim().max(500).optional(),
  }).strict()).max(10).optional(),
}).superRefine((value, context) => {
  if (value.evidenceObjectKeys && value.photos) {
    context.addIssue({ code: 'custom', path: ['photos'], message: 'Use photos instead of evidenceObjectKeys when supplying photo metadata' });
  }
  const seen = new Set<string>();
  value.checklist.forEach((item, index) => {
    if (seen.has(item.itemId)) {
      context.addIssue({
        code: 'custom',
        path: ['checklist', index, 'itemId'],
        message: 'itemId must be unique',
      });
    }
    seen.add(item.itemId);
  });
});

export type CompleteVisitInput = z.infer<typeof CompleteVisitSchema>;

export const CompletionReviewSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().min(1).max(1000).optional(),
}).strict();

export type CompletionReviewInput = z.infer<typeof CompletionReviewSchema>;

/**
 * angle and phase are optional: the published contract needs only contentType, and one post-wash photo is required.
 * phase MISSED issues a key for missed-visit evidence on a SCHEDULED visit.
 */
export const EvidenceUploadUrlSchema = z.object({
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  angle: z.enum(['FRONT', 'REAR', 'DASHBOARD', 'WHEELS']).default('FRONT'),
  phase: z.enum(['BEFORE', 'AFTER', 'MISSED']).default('AFTER'),
}).strict();

export function parseCompleteVisitBody(body: unknown): CompleteVisitInput {
  const result = CompleteVisitSchema.safeParse(body ?? {});
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
}

export function parseCompletionReviewBody(body: unknown): CompletionReviewInput {
  const result = CompletionReviewSchema.safeParse(body ?? {});
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
}

export function parseEvidenceUploadUrlBody(body: unknown): z.infer<typeof EvidenceUploadUrlSchema> {
  const result = EvidenceUploadUrlSchema.safeParse(body ?? {});
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
}
