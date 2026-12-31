import { ValidationError } from '@api-hub/utils';

import { LOCALE, type Locale } from './constants';
import { serviceCode } from './eligibility';
import { REVIEW_ERROR, ReviewError } from './errors';
import type {
  ExecutionSnapshot,
  LocalizedText,
  PolicyValues,
  ReviewAnswers,
  TemplateContent,
  TemplateQuestion,
  TemplateScope,
  TemplateTag,
  TemplateVersion,
} from './models';

export const GLOBAL_SCOPE = 'GLOBAL';
export const MAX_QUESTIONS_SHOWN = 4;

/** Normalises the scope and names its partition. One template owns one scope at a time. */
export function resolveScope(scope: TemplateScope): { scope: TemplateScope; scopeKey: string } {
  const { packageId, communityId, serviceCode: code, categoryId } = scope;
  const chosen = [packageId, code, categoryId].filter(Boolean).length;
  if (chosen > 1 || (communityId && !packageId)) {
    throw new ValidationError('Scope must be one of: global, category, service, package, or package with community');
  }
  if (packageId && communityId) return { scope: { packageId, communityId }, scopeKey: `PACKAGE#${packageId}#COMMUNITY#${communityId}` };
  if (packageId) return { scope: { packageId }, scopeKey: `PACKAGE#${packageId}` };
  if (code) return { scope: { serviceCode: serviceCode(code) }, scopeKey: `SERVICE#${serviceCode(code)}` };
  if (categoryId) return { scope: { categoryId }, scopeKey: `CATEGORY#${categoryId}` };
  return { scope: {}, scopeKey: GLOBAL_SCOPE };
}

/** Most specific first. Service codes are sorted, so the choice never depends on their order. */
export function scopeCandidates(
  snapshot: Pick<ExecutionSnapshot, 'packageId' | 'communityId' | 'deliveredServiceCodes' | 'categoryId'>,
): string[] {
  return [
    ...(snapshot.communityId ? [`PACKAGE#${snapshot.packageId}#COMMUNITY#${snapshot.communityId}`] : []),
    `PACKAGE#${snapshot.packageId}`,
    ...[...snapshot.deliveredServiceCodes].sort().map((code) => `SERVICE#${serviceCode(code)}`),
    ...(snapshot.categoryId ? [`CATEGORY#${snapshot.categoryId}`] : []),
    GLOBAL_SCOPE,
  ];
}

/** Rules that one field alone cannot express. */
export function assertTemplateContent(content: TemplateContent): void {
  const duplicate = (values: string[]) => values.find((value, index) => values.indexOf(value) !== index);
  const repeated =
    duplicate(content.questions.map((question) => question.questionId)) ?? duplicate(content.tags.map((tag) => tag.tagId));
  if (repeated) throw new ValidationError(`${repeated} is used more than once`);
}

export function assertPublishable(content: TemplateContent): void {
  assertTemplateContent(content);
  const enabled = content.questions.filter((question) => question.enabled);
  const codes = new Set(enabled.flatMap((question) => question.applicableServiceCodes ?? []).map(serviceCode));
  const shown = (code?: string) => enabled.filter((question) => appliesTo(question, code ? [code] : [])).length;
  if (Math.max(shown(), ...[...codes].map(shown)) > MAX_QUESTIONS_SHOWN) {
    throw new ValidationError(`At most ${MAX_QUESTIONS_SHOWN} questions can be shown for one service`);
  }
}

function appliesTo(item: { applicableServiceCodes?: string[] }, delivered: string[]): boolean {
  if (!item.applicableServiceCodes?.length) return true;
  return item.applicableServiceCodes.some((code) => delivered.includes(serviceCode(code)));
}

const byOrder = (a: { order: number }, b: { order: number }) => a.order - b.order;

export function applicableQuestions(template: TemplateContent, delivered: string[]): TemplateQuestion[] {
  return template.questions.filter((question) => question.enabled && appliesTo(question, delivered)).sort(byOrder);
}

export function applicableTags(template: TemplateContent, delivered: string[]): TemplateTag[] {
  return template.tags.filter((tag) => appliesTo(tag, delivered)).sort(byOrder);
}

export function parseLocale(value: string | undefined): Locale {
  return value?.toLowerCase().startsWith('ml') ? LOCALE.MALAYALAM : LOCALE.ENGLISH;
}

/** English when the translation has not been approved yet. */
const inLocale = (text: LocalizedText, locale: Locale) => text[locale] ?? text[LOCALE.ENGLISH];

export function renderTemplate(template: TemplateVersion, delivered: string[], locale: Locale, policy: PolicyValues) {
  return {
    templateId: template.templateId,
    templateVersion: template.version,
    schemaVersion: template.schemaVersion,
    minimumClientSchemaVersion: template.minimumClientSchemaVersion,
    overallLabel: inLocale(template.overallLabel, locale),
    questions: applicableQuestions(template, delivered).map((question) => ({
      questionId: question.questionId,
      metricId: question.metricId,
      kind: question.kind,
      label: inLocale(question.label, locale),
      required: question.required,
    })),
    tags: applicableTags(template, delivered).map((tag) => ({
      tagId: tag.tagId,
      ...(tag.issueCode ? { issueCode: tag.issueCode } : {}),
      label: inLocale(tag.label, locale),
      visibleFor: tag.visibleFor,
    })),
    limits: { maxTags: policy.maxTags, maxCommentLength: policy.maxCommentLength },
  };
}

/** Checks answers against the pinned template. Shape and number ranges are already checked by the request schema. */
export function assertAnswers(answers: ReviewAnswers, template: TemplateVersion, delivered: string[], policy: PolicyValues): void {
  if (answers.templateId !== template.templateId || answers.templateVersion !== template.version) {
    throw new ReviewError(REVIEW_ERROR.TEMPLATE_VERSION_MISMATCH, 'Reload the review form and try again', 'templateVersion');
  }
  const questions = new Set(applicableQuestions(template, delivered).map((question) => question.questionId));
  const answered = answers.parameterRatings.map((item) => item.questionId);
  if (new Set(answered).size !== answered.length || answered.some((id) => !questions.has(id))) {
    throw new ReviewError(REVIEW_ERROR.INVALID_QUESTION, 'parameterRatings has a repeated or unknown question', 'parameterRatings');
  }
  const selectable = new Set(
    applicableTags(template, delivered)
      .filter((tag) => tag.visibleFor.includes(answers.overallRating))
      .map((tag) => tag.tagId),
  );
  const tags = answers.feedbackTagIds;
  if (new Set(tags).size !== tags.length || tags.length > policy.maxTags || tags.some((id) => !selectable.has(id))) {
    throw new ReviewError(
      REVIEW_ERROR.INVALID_FEEDBACK_TAG,
      `feedbackTagIds must be at most ${policy.maxTags} different tags offered for this rating`,
      'feedbackTagIds',
    );
  }
  if ((answers.comment?.length ?? 0) > policy.maxCommentLength) {
    throw new ValidationError(`comment must be at most ${policy.maxCommentLength} characters`);
  }
}
