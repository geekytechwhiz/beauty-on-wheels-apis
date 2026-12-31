import { ISSUE_CODE, type IssueCode } from './constants';
import type { PolicyValues, ReviewPolicy, TemplateContent, TemplateQuestion, TemplateTag } from './models';

/** Before every visit, so seeded templates also cover visits completed before the seed ran. */
export const SEED_EFFECTIVE_FROM = '2020-01-01T00:00:00.000Z';

export const DEFAULT_POLICY_VALUES: PolicyValues = {
  reviewWindowHours: 7 * 24,
  editWindowHours: 48,
  maxTags: 6,
  maxCommentLength: 1000,
  maxIssueReportsPerDay: 10,
};

export const DEFAULT_POLICY: ReviewPolicy = {
  scopeKey: 'DEFAULT',
  version: 0,
  effectiveFrom: SEED_EFFECTIVE_FROM,
  values: DEFAULT_POLICY_VALUES,
};

const question = (questionId: string, label: string, order: number): TemplateQuestion => ({
  questionId,
  metricId: questionId,
  kind: 'star',
  label: { 'en-IN': label },
  order,
  required: false,
  enabled: true,
});

const POSITIVE = [4, 5];
const NEUTRAL = [3];
const NEGATIVE = [1, 2];
const ANY = [1, 2, 3, 4, 5];

const tag = (tagId: string, label: string, visibleFor: number[], issueCode?: IssueCode): Omit<TemplateTag, 'order'> => ({
  tagId,
  label: { 'en-IN': label },
  visibleFor,
  ...(issueCode ? { issueCode } : {}),
});

/** `exterior` adds the tags that make no sense when only the interior was cleaned. */
function tags(exterior: boolean): TemplateTag[] {
  return [
    tag('SPOTLESS_FINISH', 'Spotless finish', POSITIVE),
    tag('ON_TIME', 'On time', POSITIVE),
    tag('ATTENTION_TO_DETAIL', 'Attention to detail', POSITIVE),
    tag('HASSLE_FREE', 'Hassle-free', POSITIVE),
    tag('GREAT_SERVICE', 'Great service', POSITIVE),
    tag('MISSED_SPOTS', 'Missed a few spots', NEUTRAL),
    tag('CLEANING_COULD_IMPROVE', 'Cleaning could be better', NEUTRAL),
    tag('TIMING_COULD_IMPROVE', 'Timing could be better', NEUTRAL),
    tag('AVERAGE_FINISH', 'Average finish', NEUTRAL),
    tag('INCOMPLETE_WASH', 'Cleaning was incomplete', NEGATIVE, ISSUE_CODE.INCOMPLETE_WASH),
    ...(exterior
      ? [
          tag('WATER_MARKS', 'Water marks left', NEGATIVE, ISSUE_CODE.WATER_MARKS),
          tag('WHEELS_NOT_CLEANED', 'Wheels not cleaned', NEGATIVE, ISSUE_CODE.WHEELS_NOT_CLEANED),
        ]
      : []),
    tag('LATE_SERVICE', 'Service was late', NEGATIVE, ISSUE_CODE.LATE_SERVICE),
    tag('VEHICLE_DAMAGE', 'My vehicle was damaged', ANY, ISSUE_CODE.VEHICLE_DAMAGE),
    tag('SERVICE_NOT_PERFORMED', 'The service was not done', ANY, ISSUE_CODE.SERVICE_NOT_PERFORMED),
    tag('OTHER_ISSUE', 'Something else', ANY, ISSUE_CODE.OTHER_ISSUE),
  ].map((item, index) => ({ ...item, order: index + 1 }));
}

const template = (questions: Array<[string, string]>, exterior: boolean): TemplateContent => ({
  overallLabel: { 'en-IN': 'How was your service?' },
  questions: questions.map(([id, label], index) => question(id, label, index + 1)),
  tags: tags(exterior),
  minimumClientSchemaVersion: 1,
});

export const SEED_TEMPLATES = {
  /** Also used when the service is not mapped, so it has no exterior-only tags. */
  global: template(
    [['CLEANING_QUALITY', 'Cleaning quality'], ['ATTENTION_TO_DETAIL', 'Attention to detail'], ['SERVICE_CONVENIENCE', 'Service convenience']],
    false,
  ),
  exterior: template(
    [['EXTERIOR_CLEANLINESS', 'Exterior cleanliness'], ['WHEELS_TYRES', 'Wheels & tyres'], ['FINISHING_DRYING', 'Finishing & drying'], ['SERVICE_TIMING', 'Service timing']],
    true,
  ),
  interior: template(
    [['SEATS_UPHOLSTERY', 'Seats & upholstery'], ['FLOOR_CARPETS', 'Floor & carpets'], ['DASHBOARD_SURFACES', 'Dashboard & surfaces'], ['INTERIOR_FRESHNESS', 'Interior freshness']],
    false,
  ),
  full: template(
    [['EXTERIOR_CLEANLINESS', 'Exterior cleanliness'], ['INTERIOR_CLEANLINESS', 'Interior cleanliness'], ['FINISHING_DETAILING', 'Finishing & detailing'], ['SERVICE_TIMING', 'Service timing']],
    true,
  ),
} as const;
export type SeedTemplateName = keyof typeof SEED_TEMPLATES;
