import { EventSchemaError } from '@api-hub/middleware';
import type { LambdaRequest } from '@api-hub/utils';
import { z } from 'zod';

import { ISSUE_CODE, SUBJECT_TYPE } from '../domain/constants';
import type { PolicyValues, ReviewAnswers, TemplateContent, TemplateScope } from '../domain/models';
import { parseLocale } from '../domain/templates';

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const MAX_TEXT = 1000;

/** Ids become part of storage keys, so separators are refused. */
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'Must be 1-128 letters, digits or _ . : -');
const code = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'Must be a code such as CLEANING_QUALITY');
const stars = z.number().int().min(1).max(5);
const revision = z.number().int().min(1);
const instant = z.iso.datetime({ offset: true });

/** Plain text. Clients show it as text, never as markup. */
const text = z
  .string()
  .max(MAX_TEXT)
  // eslint-disable-next-line no-control-regex -- control characters are what is refused
  .regex(/^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]*$/, 'Must be plain text')
  .transform((value) => value.trim() || undefined);

const answers = {
  templateId: id,
  templateVersion: revision,
  overallRating: stars,
  parameterRatings: z.array(z.object({ questionId: code, rating: stars }).strict()).max(4).default([]),
  feedbackTagIds: z.array(code).max(6).default([]),
  comment: text.optional(),
};

const SubmitSchema = z.object(answers).strict();
const ReviseSchema = z.object({ expectedRevision: revision, ...answers }).strict();
const VisitSchema = z.object({ planId: id, visitId: id });
const PageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  nextToken: z.string().min(1).max(1024).optional(),
});

const ReportIssueSchema = z
  .object({
    subject: z.object({ type: z.literal(SUBJECT_TYPE.PACKAGE_VISIT), planId: id, visitId: id }).strict(),
    issueCode: z.enum(ISSUE_CODE),
    description: text.optional(),
  })
  .strict();

const label = z.string().trim().min(1).max(120);
const LocalizedTextSchema = z.object({ 'en-IN': label, 'ml-IN': label.optional() }).strict();
const serviceCodes = z.array(id).max(20).optional();

const TemplateContentSchema = z
  .object({
    overallLabel: LocalizedTextSchema,
    questions: z
      .array(
        z
          .object({
            questionId: code,
            metricId: code,
            kind: z.literal('star'),
            label: LocalizedTextSchema,
            order: z.number().int().min(1).max(100),
            required: z.literal(false),
            enabled: z.boolean(),
            applicableServiceCodes: serviceCodes,
          })
          .strict(),
      )
      .max(20),
    tags: z
      .array(
        z
          .object({
            tagId: code,
            issueCode: z.enum(ISSUE_CODE).optional(),
            label: LocalizedTextSchema,
            order: z.number().int().min(1).max(100),
            visibleFor: z.array(stars).min(1).max(5),
            applicableServiceCodes: serviceCodes,
          })
          .strict(),
      )
      .max(40),
    minimumClientSchemaVersion: revision,
  })
  .strict() satisfies z.ZodType<TemplateContent>;

const TemplateScopeSchema = z
  .object({ packageId: id.optional(), communityId: id.optional(), serviceCode: id.optional(), categoryId: id.optional() })
  .strict() satisfies z.ZodType<TemplateScope>;

const CreateTemplateSchema = z
  .object({ name: z.string().trim().min(1).max(120), scope: TemplateScopeSchema, content: TemplateContentSchema })
  .strict();
const SaveDraftSchema = z.object({ templateId: id, expectedRevision: revision, content: TemplateContentSchema }).strict();
const PublishSchema = z.object({ templateId: id, expectedRevision: revision, effectiveFrom: instant.optional() }).strict();
const ArchiveSchema = z.object({ templateId: id, expectedRevision: revision }).strict();

const PolicyValuesSchema = z
  .object({
    reviewWindowHours: z.number().int().min(24).max(720),
    editWindowHours: z.number().int().min(0).max(168),
    maxTags: z.number().int().min(0).max(6),
    maxCommentLength: z.number().int().min(0).max(MAX_TEXT),
    maxIssueReportsPerDay: z.number().int().min(1).max(50),
  })
  .strict() satisfies z.ZodType<PolicyValues>;
const SavePolicySchema = z
  .object({
    communityId: id.optional(),
    expectedVersion: z.number().int().min(0),
    values: PolicyValuesSchema,
    effectiveFrom: instant.optional(),
  })
  .strict();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
}

const path = (request: LambdaRequest): Record<string, unknown> => request.event?.pathParameters ?? request.pathParameters ?? {};
const query = (request: LambdaRequest): Record<string, unknown> => request.event?.queryStringParameters ?? {};
const body = (request: LambdaRequest): object => {
  const value: unknown = request.body;
  return parse(z.record(z.string(), z.unknown()), value ?? {});
};
/** The template is named by the path only. */
const withTemplateId = (request: LambdaRequest) => {
  const { templateId, ...rest } = body(request) as Record<string, unknown>;
  parse(z.undefined('templateId belongs in the path'), templateId);
  return { ...rest, templateId: path(request).templateId };
};

export const parseVisit = (request: LambdaRequest) =>
  parse(VisitSchema, { planId: query(request).planId, visitId: path(request).visitId });
export const parseContext = (request: LambdaRequest) => ({
  ...parseVisit(request),
  locale: parseLocale(parse(z.string().max(35).optional(), query(request).locale)),
});
export const parseSubmit = (request: LambdaRequest): { planId: string; visitId: string; answers: ReviewAnswers } => ({
  ...parseVisit(request),
  answers: parse(SubmitSchema, body(request)),
});
export const parseReviewId = (request: LambdaRequest): string => parse(id, path(request).reviewId);
export const parseRevise = (request: LambdaRequest): { reviewId: string; expectedRevision: number; answers: ReviewAnswers } => {
  const { expectedRevision, ...rest } = parse(ReviseSchema, body(request));
  return { reviewId: parseReviewId(request), expectedRevision, answers: rest };
};
export const parsePage = (request: LambdaRequest) => parse(PageSchema, query(request));
export const parseReportIssue = (request: LambdaRequest) => {
  const { subject, issueCode, description } = parse(ReportIssueSchema, body(request));
  return { planId: subject.planId, visitId: subject.visitId, issueCode, description };
};
export const parseCaseId = (request: LambdaRequest): string => parse(id, path(request).caseId);

export const parseCreateTemplate = (request: LambdaRequest) => parse(CreateTemplateSchema, body(request));
export const parseTemplateVersion = (request: LambdaRequest) =>
  parse(z.object({ templateId: id, version: z.coerce.number().int().min(1).max(999_999) }), path(request));
export const parseSaveDraft = (request: LambdaRequest) => parse(SaveDraftSchema, withTemplateId(request));
export const parsePublish = (request: LambdaRequest) => parse(PublishSchema, withTemplateId(request));
export const parseArchive = (request: LambdaRequest) => parse(ArchiveSchema, withTemplateId(request));
export const parsePolicyScope = (request: LambdaRequest) => parse(id.optional(), query(request).communityId);
export const parseSavePolicy = (request: LambdaRequest) => parse(SavePolicySchema, body(request));
