import { visitFacts } from '../testing/fixtures';
import {
  addHours,
  canReportIssue,
  editDeadline,
  effectiveState,
  isReviewable,
  storedState,
  toExecutionSnapshot,
} from './eligibility';
import type { TemplateVersion, VisitFacts } from './models';
import { DEFAULT_POLICY_VALUES, SEED_TEMPLATES } from './seeds';
import { assertAnswers, assertPublishable, parseLocale, renderTemplate, resolveScope, scopeCandidates } from './templates';

const at = (iso: string) => new Date(iso);
const completed = (overrides = {}) => visitFacts({ completedAt: '2026-01-05T04:00:00.000Z', ...overrides }) as ReturnType<typeof visitFacts> & { completedAt: string };

describe('eligibility rules', () => {
  it.each<[string, Partial<VisitFacts>, boolean]>([
    ['completed and paid', {}, true],
    ['waiting for the completion check', { validationStatus: 'pendingReview' }, true],
    ['not paid', { paid: false }, false],
    ['without a completion time', { completedAt: undefined }, false],
    ...['SCHEDULED', 'IN_PROGRESS', 'CANCELLED', 'MISSED', 'UNSCHEDULED'].map((status): [string, Partial<VisitFacts>, boolean] => [status, { status }, false]),
  ])('%s', (_name, overrides, expected) => {
    expect(isReviewable(visitFacts(overrides))).toBe(expected);
  });

  it('is open until one millisecond before the deadline, and closed on it', () => {
    const record = { state: 'eligible', expiresAt: '2026-01-12T04:00:00.000Z' } as const;
    expect(effectiveState(record, at('2026-01-12T03:59:59.999Z'))).toBe('eligible');
    expect(effectiveState(record, at('2026-01-12T04:00:00.000Z'))).toBe('expired');
    expect(effectiveState(record, at('2026-01-12T04:00:00.001Z'))).toBe('expired');
    expect(effectiveState({ ...record, state: 'reviewed' }, at('2027-01-01T00:00:00.000Z'))).toBe('reviewed');
    expect(effectiveState(null, new Date())).toBe('ineligible');
  });

  it('revokes a rejected completion only while it is not reviewed', () => {
    const rejected = completed({ validationStatus: 'rejected' });
    expect(storedState(rejected)).toBe('revoked');
    expect(storedState(rejected, 'review-1')).toBe('reviewed');
    expect(storedState(completed({ bookingReviewId: 'old-1' }))).toBe('reviewed');
  });

  it('ends editing at the review deadline when that comes first', () => {
    expect(editDeadline('2026-01-05T05:00:00.000Z', '2026-01-12T04:00:00.000Z', { editWindowHours: 48 })).toBe('2026-01-07T05:00:00.000Z');
    expect(editDeadline('2026-01-12T03:00:00.000Z', '2026-01-12T04:00:00.000Z', { editWindowHours: 48 })).toBe('2026-01-12T04:00:00.000Z');
    expect(addHours('2026-01-05T04:00:00.000Z', 168)).toBe('2026-01-12T04:00:00.000Z');
  });

  it('never invents who did the work', () => {
    expect(toExecutionSnapshot(completed()).attributionStatus).toBe('known');
    expect(toExecutionSnapshot(completed({ actualStaffIds: [] })).attributionStatus).toBe('partial');
    expect(toExecutionSnapshot(completed({ crewId: undefined, actualStaffIds: [] })).attributionStatus).toBe('unknown');
  });

  it('accepts a problem report for any visit whose date has come, in the local time of the service', () => {
    const now = at('2026-01-04T19:00:00.000Z'); // 00:30 on 5 January in Kolkata
    const planned = { status: 'SCHEDULED', serviceTimezone: 'Asia/Kolkata' };
    expect(canReportIssue({ ...planned, serviceLocalDate: '2026-01-05' }, now)).toBe(true);
    expect(canReportIssue({ ...planned, serviceLocalDate: '2026-01-06' }, now)).toBe(false);
    expect(canReportIssue({ ...planned, status: 'MISSED', serviceLocalDate: '2026-01-04' }, now)).toBe(true);
    expect(canReportIssue({ ...planned, status: 'CANCELLED', serviceLocalDate: '2026-01-06' }, now)).toBe(true);
    expect(canReportIssue({ ...planned, status: 'UNSCHEDULED' }, now)).toBe(false);
  });
});

describe('template rules', () => {
  const version = (name: keyof typeof SEED_TEMPLATES): TemplateVersion => ({
    ...SEED_TEMPLATES[name], templateId: 'template-1', version: 1, schemaVersion: 1, scope: {}, publishedAt: '', effectiveFrom: '',
  });
  const answers = (overrides = {}) => ({
    templateId: 'template-1', templateVersion: 1, overallRating: 2, parameterRatings: [], feedbackTagIds: [], ...overrides,
  });
  const check = (overrides: object, name: keyof typeof SEED_TEMPLATES = 'exterior') => () =>
    assertAnswers(answers(overrides), version(name), ['exterior-wash'], DEFAULT_POLICY_VALUES);

  it('goes from the most specific scope to the global one, whatever the order of service codes', () => {
    const snapshot = { packageId: 'p', communityId: 'c', deliveredServiceCodes: ['wax', 'foam'], categoryId: 'k' };
    const expected = ['PACKAGE#p#COMMUNITY#c', 'PACKAGE#p', 'SERVICE#foam', 'SERVICE#wax', 'CATEGORY#k', 'GLOBAL'];
    expect(scopeCandidates(snapshot)).toEqual(expected);
    expect(scopeCandidates({ ...snapshot, deliveredServiceCodes: ['foam', 'wax'] })).toEqual(expected);
  });

  it('refuses a scope that mixes levels', () => {
    expect(() => resolveScope({ communityId: 'c' })).toThrow('Scope must be one of');
    expect(() => resolveScope({ packageId: 'p', serviceCode: 's' })).toThrow('Scope must be one of');
    expect(resolveScope({ serviceCode: ' Exterior-Wash ' }).scopeKey).toBe('SERVICE#exterior-wash');
  });

  it('accepts only questions and tags of the form, each once, and tags offered for the rating', () => {
    expect(check({ parameterRatings: [{ questionId: 'WHEELS_TYRES', rating: 1 }], feedbackTagIds: ['WATER_MARKS', 'LATE_SERVICE'] })).not.toThrow();
    expect(check({ parameterRatings: [{ questionId: 'SEATS_UPHOLSTERY', rating: 1 }] })).toThrow(expect.objectContaining({ code: 'INVALID_QUESTION' }));
    expect(check({ parameterRatings: [1, 2].map((rating) => ({ questionId: 'WHEELS_TYRES', rating })) })).toThrow(expect.objectContaining({ code: 'INVALID_QUESTION' }));
    expect(check({ feedbackTagIds: ['SPOTLESS_FINISH'] })).toThrow(expect.objectContaining({ code: 'INVALID_FEEDBACK_TAG' }));
    expect(check({ feedbackTagIds: ['WATER_MARKS', 'WATER_MARKS'] })).toThrow(expect.objectContaining({ code: 'INVALID_FEEDBACK_TAG' }));
    expect(check({ feedbackTagIds: ['WATER_MARKS'] }, 'interior')).toThrow(expect.objectContaining({ code: 'INVALID_FEEDBACK_TAG' }));
    expect(check({ templateVersion: 2 })).toThrow(expect.objectContaining({ code: 'TEMPLATE_VERSION_MISMATCH' }));
  });

  it('offers damage and a missing service at every rating', () => {
    for (const template of Object.values(SEED_TEMPLATES)) {
      for (const tagId of ['VEHICLE_DAMAGE', 'SERVICE_NOT_PERFORMED']) {
        expect(template.tags.find((tag) => tag.tagId === tagId)?.visibleFor).toEqual([1, 2, 3, 4, 5]);
      }
      expect(() => assertPublishable(template)).not.toThrow();
    }
  });

  it('refuses more than four questions for one service', () => {
    const [first] = SEED_TEMPLATES.global.questions;
    const questions = [1, 2, 3, 4, 5].map((order) => ({ ...first, questionId: `Q${order}`, order }));
    expect(() => assertPublishable({ ...SEED_TEMPLATES.global, questions })).toThrow('At most 4');
    const split = questions.map((question, index) => ({ ...question, applicableServiceCodes: [index < 3 ? 'foam' : 'wax'] }));
    expect(() => assertPublishable({ ...SEED_TEMPLATES.global, questions: split })).not.toThrow();
  });

  it('uses English where a translation is missing', () => {
    const template = version('global');
    template.questions = [{ ...template.questions[0], label: { 'en-IN': 'Quality', 'ml-IN': 'ഗുണനിലവാരം' } }, template.questions[1]];
    const rendered = renderTemplate(template, [], parseLocale('ml'), DEFAULT_POLICY_VALUES);
    expect(rendered.questions.map((question) => question.label)).toEqual(['ഗുണനിലവാരം', 'Attention to detail']);
    expect(parseLocale('fr-FR')).toBe('en-IN');
  });
});
