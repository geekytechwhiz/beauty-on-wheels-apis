import { EventSchemaError } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';
import { z } from 'zod';

import { ONBOARDING_SECTION } from '../domain/onboarding';
import { RESTRICTED_FUNCTION_VALUES } from '../domain/vendor-restriction';

const ChangeIssueSchema = z
  .object({
    section: z.enum([
      ONBOARDING_SECTION.BUSINESS_INFO,
      ONBOARDING_SECTION.COMMUNITIES,
      ONBOARDING_SECTION.DOCUMENTS,
      ONBOARDING_SECTION.BANK_DETAILS,
    ]),
    documentId: z.string().trim().min(1).max(128).optional(),
    message: z.string().trim().min(1).max(300),
  })
  .strict()
  .refine((issue) => !issue.documentId || issue.section === ONBOARDING_SECTION.DOCUMENTS, {
    message: 'documentId is only allowed for the DOCUMENTS section',
    path: ['documentId'],
  });

export const RequestVendorChangesRequestSchema = z
  .object({
    note: z.string().trim().min(1).max(500).optional(),
    issues: z.array(ChangeIssueSchema).min(1).max(20),
  })
  .strict()
  .refine(
    ({ issues }) => {
      const ids = issues.flatMap((issue) => issue.documentId ?? []);
      return new Set(ids).size === ids.length;
    },
    { message: 'A document can be listed once', path: ['issues'] },
  );
export type RequestVendorChangesRequest = z.infer<typeof RequestVendorChangesRequestSchema>;

export const SetVendorRestrictionRequestSchema = z
  .object({
    reason: z.string().trim().min(1).max(500),
    restrictedFunctions: z.array(z.enum(RESTRICTED_FUNCTION_VALUES)).min(1).max(RESTRICTED_FUNCTION_VALUES.length),
    requiredActions: z.array(z.string().trim().min(1).max(300)).min(1).max(10),
  })
  .strict();
export type SetVendorRestrictionRequest = z.infer<typeof SetVendorRestrictionRequestSchema>;

function parse<T extends z.ZodTypeAny>(schema: T, req: LambdaRequest): z.infer<T> {
  const result = schema.safeParse(req.body);
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  req.body = result.data;
  return result.data;
}

export const validateRequestVendorChangesRequest = (req: LambdaRequest) => parse(RequestVendorChangesRequestSchema, req);
export const validateSetVendorRestrictionRequest = (req: LambdaRequest) => parse(SetVendorRestrictionRequestSchema, req);
