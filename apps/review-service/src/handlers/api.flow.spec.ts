/* eslint-disable mvrx/no-controller-business-logic, mvrx/no-process-env-outside-config -- test-only: sets switches and drives the handlers */
import { describeWithDynamo, reviewTable } from '../testing/review-table.test-helper';

import { randomUUID } from 'crypto';

import type { VisitFacts } from '../domain/models';
import { SEED_TEMPLATES } from '../domain/seeds';
import { BookingVisitsClient } from '../integrations/booking-visits.client';
import { REVIEW_ERROR, ReviewError } from '../domain/errors';
import { getReviewsRepository } from '../repositories/reviews.repository';
import { runSeed } from '../scripts/seed-review-templates';
import { getEligibilityService } from '../services/eligibility.service';
import { hoursAgo, visitFacts } from '../testing/fixtures';
import * as admin from './admin';
import * as customer from './customer';

interface CallOptions {
  userId?: string;
  roles?: string[];
  path?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  key?: string | null;
}

async function call(handler: unknown, options: CallOptions = {}) {
  const key = options.key === undefined ? randomUUID() : options.key;
  const response = (await (handler as (event: unknown, context: unknown) => Promise<unknown>)(
    {
      httpMethod: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      pathParameters: options.path ?? null,
      queryStringParameters: options.query ?? null,
      body: options.body === undefined ? null : JSON.stringify(options.body),
      requestContext: {
        requestId: 'request-1',
        authorizer: {
          principalId: 'cognito-sub', identityId: 'cognito-sub', permissions: '[]',
          roles: JSON.stringify(options.roles ?? ['customer']),
          ...(options.userId ? { userId: options.userId } : {}),
        },
      },
    },
    { awsRequestId: 'request-1', getRemainingTimeInMillis: () => 10_000 },
  )) as { statusCode: number; body: string };
  const body = response.body ? JSON.parse(response.body) : undefined;
  return {
    status: response.statusCode, raw: response.body, data: body?.data, code: body?.error?.code,
    /** What a caller could compare: everything except the time and the request id. */
    failure: { message: body?.message, error: body?.error },
  };
}

const FLAGS = ['QUALITY_CASE_ENABLED', 'REVIEW_WRITE_ENABLED', 'REVIEW_EDIT_ENABLED', 'DYNAMIC_TEMPLATES_ENABLED'];

describeWithDynamo('review API (DynamoDB Local)', () => {
  const saved = { ...process.env };
  const visits = new Map<string, VisitFacts>();
  let bookingDown = false;
  let booking: jest.SpyInstance;
  let userId: string;
  let visit: VisitFacts;

  const addVisit = (overrides: Partial<VisitFacts> = {}) => {
    const facts = visitFacts({ visitId: randomUUID(), planId: randomUUID(), customerId: userId, ...overrides });
    visits.set(facts.visitId, facts);
    return facts;
  };
  const change = (facts: VisitFacts, overrides: Partial<VisitFacts>) => {
    const next = { ...visits.get(facts.visitId)!, sourceVersion: visits.get(facts.visitId)!.sourceVersion + 1, ...overrides };
    visits.set(facts.visitId, next);
    return next;
  };
  const at = (facts: VisitFacts) => ({ path: { visitId: facts.visitId }, query: { planId: facts.planId } });
  const context = (facts = visit, user = userId) => call(customer.handleGetReviewContext, { userId: user, ...at(facts) });
  const answers = { templateId: 'TPL-SEED-GLOBAL', templateVersion: 1, overallRating: 5 };
  const submit = (body: object = answers, options: CallOptions & { facts?: VisitFacts } = {}) =>
    call(customer.handleSubmitReview, { userId, ...at(options.facts ?? visit), body, ...options });
  const revise = (reviewId: string, body: object, options: CallOptions = {}) =>
    call(customer.handleReviseReview, { userId, path: { reviewId }, body: { ...answers, expectedRevision: 1, ...body }, ...options });
  const report = (issueCode: string, options: CallOptions & { facts?: VisitFacts; description?: string } = {}) => {
    const { planId, visitId } = options.facts ?? visit;
    return call(customer.handleReportServiceIssue, {
      userId, body: { subject: { type: 'packageVisit', planId, visitId }, issueCode, ...(options.description ? { description: options.description } : {}) }, ...options,
    });
  };
  const rows = async (entityType: string, owner = userId) =>
    (await reviewTable.rows(entityType)).filter((row) => JSON.stringify(row).includes(owner));
  const asAdmin = { userId: 'admin-1', roles: ['admin'] };

  beforeAll(async () => {
    process.env.CURSOR_SIGNING_SECRET = 'test-secret';
    await reviewTable.create();
    await runSeed({ apply: true });
  });
  afterAll(async () => {
    process.env = saved;
    await reviewTable.drop();
  });
  beforeEach(() => {
    for (const name of FLAGS) process.env[name] = 'true';
    process.env.REVIEW_COMMUNITIES = '*';
    bookingDown = false;
    booking = jest.spyOn(BookingVisitsClient.prototype, 'getVisit').mockImplementation(async (planId, visitId) => {
      if (bookingDown) throw new ReviewError(REVIEW_ERROR.SOURCE_UNAVAILABLE, 'down');
      const facts = visits.get(visitId);
      return facts?.planId === planId ? facts : null;
    });
    userId = `user-${randomUUID()}`;
    visit = addVisit();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('switches', () => {
    it('accepts nothing while everything is off, and still answers reads', async () => {
      for (const name of FLAGS) delete process.env[name];
      expect(await submit()).toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
      expect(await report('VEHICLE_DAMAGE')).toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
      expect((await context()).data.eligibility).toMatchObject({ state: 'eligible', canSubmit: false, canReportIssue: false });
      expect(await rows('Review')).toEqual([]);
      expect(await rows('ReviewOutbox')).toEqual([]);
    });

    it('does not accept reviews while nobody handles cases', async () => {
      process.env.QUALITY_CASE_ENABLED = 'false';
      expect(await submit()).toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
    });

    it('opens only the listed communities', async () => {
      process.env.REVIEW_COMMUNITIES = 'community-2';
      expect((await submit()).status).toBe(403);
      const listed = addVisit({ communityId: 'community-2' });
      expect((await submit(answers, { facts: listed })).status).toBe(201);
    });
  });

  describe('context', () => {
    it('returns the form without vendor, crew, staff, policy or storage details', async () => {
      const { status, data, raw } = await context();
      expect(status).toBe(200);
      expect(data).toMatchObject({
        subject: { type: 'packageVisit', visitId: visit.visitId },
        service: { label: 'Exterior wash', vehicleLabel: 'Honda City', validationStatus: 'pendingReview' },
        eligibility: { state: 'eligible', canSubmit: true, canReportIssue: true },
        template: { templateId: 'TPL-SEED-GLOBAL', templateVersion: 1 },
        existingReview: null,
      });
      expect(raw).not.toMatch(/secret|crew|staff|vendor|scopeKey|PK|SUBJECT#/i);
    });

    it('gives the same 404 for a missing visit, a foreign visit and the wrong plan', async () => {
      const foreign = addVisit({ customerId: 'someone-else' });
      const results = [
        await context({ ...visit, visitId: 'missing' }),
        await context(foreign),
        await context({ ...visit, planId: 'other-plan' }),
      ];
      expect(results.map((result) => result.status)).toEqual([404, 404, 404]);
      expect(new Set(results.map((result) => JSON.stringify(result.failure))).size).toBe(1);
      expect(await submit(answers, { facts: foreign })).toMatchObject({ status: 404 });
      expect(await report('LATE_SERVICE', { facts: foreign })).toMatchObject({ status: 404 });
    });

    it.each([
      ['planned', { status: 'SCHEDULED', completedAt: undefined }],
      ['missed', { status: 'MISSED', completedAt: undefined }],
      ['unpaid', { paid: false }],
    ])('does not open a %s visit', async (_name, overrides) => {
      const other = addVisit(overrides);
      expect((await context(other)).data).toMatchObject({ eligibility: { state: 'ineligible' }, template: null });
      expect(await submit(answers, { facts: other })).toMatchObject({ status: 409, code: 'REVIEW_NOT_ELIGIBLE' });
    });

    it('needs a signed-in application user', async () => {
      expect((await call(customer.handleGetReviewContext, at(visit))).status).toBe(401);
    });
  });

  describe('eligibility', () => {
    it('is created once by parallel deliveries, and keeps its deadline, form and crew', async () => {
      await Promise.all(Array.from({ length: 8 }, () => getEligibilityService().projectVisit(visit.planId, visit.visitId, 5)));
      const [before] = await rows('ReviewEligibility');
      const reassigned = change(visit, { crewId: 'crew-2', actualStaffIds: ['staff-2'], completedAt: hoursAgo(0), validationStatus: 'approved' });
      await getEligibilityService().project(reassigned);
      const after = await rows('ReviewEligibility');
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ expiresAt: before.expiresAt, snapshot: before.snapshot, policy: before.policy, validationStatus: 'approved' });
    });

    it('ends in the same state when events arrive in the wrong order', async () => {
      const older = { ...visit };
      const rejected = change(visit, { validationStatus: 'rejected' });
      await getEligibilityService().project(rejected);
      await getEligibilityService().project(older);
      expect((await rows('ReviewEligibility'))[0]).toMatchObject({ state: 'revoked', sourceVersion: 6 });
      expect(await submit()).toMatchObject({ status: 409, code: 'REVIEW_NOT_ELIGIBLE' });
    });

    it('retries an event that is newer than what Booking shows', async () => {
      await expect(getEligibilityService().projectVisit(visit.planId, visit.visitId, 6)).rejects.toThrow('announced visit version');
    });

    it('keeps the review and marks it when the completion is rejected later', async () => {
      const { data } = await submit();
      await getEligibilityService().project(change(visit, { validationStatus: 'rejected' }));
      expect((await rows('Review'))[0]).toMatchObject({ reviewId: data.reviewId, completionDisputed: true, overallRating: 5, revision: 1 });
      expect((await context()).data.eligibility.state).toBe('reviewed');
      expect((await revise(data.reviewId, { overallRating: 1 })).status).toBe(200);
      expect((await rows('Review'))[0]).toMatchObject({ completionDisputed: true, overallRating: 1, revision: 2 });
    });

    it('lists open visits by deadline, without expired and reviewed ones', async () => {
      const urgent = addVisit({ completedAt: hoursAgo(150) });
      const expired = addVisit({ completedAt: hoursAgo(169) });
      const reviewed = addVisit();
      for (const facts of [visit, urgent, expired, reviewed]) await context(facts);
      await submit(answers, { facts: reviewed });
      const { data } = await call(customer.handleListReviewEligibility, { userId });
      expect(data.items.map((item: { subject: { visitId: string } }) => item.subject.visitId)).toEqual([urgent.visitId, visit.visitId]);
    });

    it('treats a review that Booking already holds as the review of this visit', async () => {
      await context();
      visits.set(visit.visitId, { ...visit, bookingReviewId: 'booking-review' });
      expect(await submit()).toMatchObject({ status: 409, code: 'REVIEW_ALREADY_EXISTS' });
      expect((await context()).data).toMatchObject({ eligibility: { state: 'reviewed' }, existingReview: null });
    });
  });

  describe('submit', () => {
    it('stores rating 1 and 5 with one review, one revision and one event', async () => {
      const low = addVisit();
      expect((await submit()).status).toBe(201);
      expect((await submit({ ...answers, overallRating: 1, feedbackTagIds: ['LATE_SERVICE'], comment: '  Came late <b>again</b> ' }, { facts: low })).status).toBe(201);
      expect(await rows('Review')).toHaveLength(2);
      expect((await rows('ReviewRevision', 'Came late <b>again</b>'))).toHaveLength(1);
      const events = await rows('ReviewOutbox');
      expect(events.map((event) => event.eventType)).toEqual(['Review.Submitted', 'Review.Submitted']);
      expect(JSON.stringify(events)).not.toMatch(/Came late|overallRating|Honda/);
    });

    it.each([
      ['zero', { overallRating: 0 }],
      ['six', { overallRating: 6 }],
      ['a fraction', { overallRating: 4.5 }],
      ['text', { overallRating: '5' }],
      ['no rating', { overallRating: undefined }],
      ['a foreign customer id', { customerId: 'someone-else' }],
      ['a vendor id', { vendorId: 'vendor-1' }],
      ['an unknown question', { parameterRatings: [{ questionId: 'NOPE', rating: 3 }] }],
      ['a tag for another rating', { feedbackTagIds: ['LATE_SERVICE'] }],
      ['a repeated tag', { feedbackTagIds: ['ON_TIME', 'ON_TIME'] }],
      ['seven tags', { feedbackTagIds: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'] }],
      ['a long comment', { comment: 'x'.repeat(1001) }],
      ['control characters', { comment: 'a\u0000b' }],
    ])('refuses %s and writes nothing', async (_name, overrides) => {
      expect((await submit({ ...answers, ...overrides })).status).toBe(400);
      expect(await rows('Review')).toEqual([]);
      expect(await rows('ReviewOutbox')).toEqual([]);
    });

    it('needs an Idempotency-Key', async () => {
      expect((await submit(answers, { key: null })).status).toBe(400);
    });

    it('returns the first result for the same key, also after the deadline, with switches off and Booking down', async () => {
      const key = randomUUID();
      const first = await submit(answers, { key });
      visits.set(visit.visitId, { ...visit, completedAt: hoursAgo(500) });
      for (const name of FLAGS) process.env[name] = 'false';
      bookingDown = true;
      const again = await submit(answers, { key });
      expect(again).toMatchObject({ status: 201, data: first.data });
      expect(await submit({ ...answers, overallRating: 4 }, { key })).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
      expect(await rows('Review')).toHaveLength(1);
    });

    it('accepts one of 20 parallel requests with different keys', async () => {
      const results = await Promise.all(Array.from({ length: 20 }, () => submit()));
      expect(results.filter((result) => result.status === 201)).toHaveLength(1);
      expect(results.filter((result) => result.code === 'REVIEW_ALREADY_EXISTS')).toHaveLength(19);
      expect(await rows('Review')).toHaveLength(1);
      expect(await rows('ReviewOutbox')).toHaveLength(1);
    });

    it('answers parallel retries of one request with one review', async () => {
      const key = randomUUID();
      const results = await Promise.all(Array.from({ length: 10 }, () => submit(answers, { key })));
      expect(results.map((result) => result.status)).toEqual(Array(10).fill(201));
      expect(new Set(results.map((result) => result.data.reviewId)).size).toBe(1);
      expect(await rows('Review')).toHaveLength(1);
    });

    it('stays at one review per visit when the idempotency record is gone', async () => {
      await submit();
      const [eligibility] = await rows('ReviewEligibility');
      // Even a damaged eligibility row cannot open the visit again.
      await reviewTable.put({ ...eligibility, state: 'eligible', reviewId: undefined });
      expect((await submit()).status).toBe(409);
      expect(await rows('Review')).toHaveLength(1);
    });

    it('refuses an expired visit and saves nothing while Booking is down', async () => {
      const old = addVisit({ completedAt: hoursAgo(168) });
      expect(await submit(answers, { facts: old })).toMatchObject({ status: 409, code: 'REVIEW_EXPIRED' });
      bookingDown = true;
      expect(await submit()).toMatchObject({ status: 502, code: 'SOURCE_UNAVAILABLE' });
      expect(await rows('Review')).toEqual([]);
    });
  });

  describe('edit', () => {
    it('replaces all answers and keeps the earlier revision', async () => {
      const { data } = await submit({ ...answers, comment: 'Great' });
      booking.mockClear();
      const edited = await revise(data.reviewId, { overallRating: 2, feedbackTagIds: ['LATE_SERVICE'] });
      expect(edited).toMatchObject({ status: 200, data: { revision: 2, createdAt: data.createdAt, editUntil: data.editUntil } });
      expect(booking).not.toHaveBeenCalled();
      const { data: current } = await call(customer.handleGetReview, { userId, path: { reviewId: data.reviewId } });
      expect(current).toMatchObject({ overallRating: 2, revision: 2, canEdit: true });
      expect(current.comment).toBeUndefined();
      const revisions = await rows('ReviewRevision', data.reviewId);
      expect(revisions.map((row) => [row.revision, row.overallRating, row.comment]).sort()).toEqual([[1, 5, 'Great'], [2, 2, undefined]]);
      expect((await rows('ReviewOutbox')).map((row) => row.eventType).sort()).toEqual(['Review.Revised', 'Review.Submitted']);
    });

    it('lets one of several parallel edits win', async () => {
      const { data } = await submit();
      const results = await Promise.all([1, 2, 3, 4].map((overallRating) => revise(data.reviewId, { overallRating })));
      expect(results.map((result) => result.status).sort()).toEqual([200, 409, 409, 409]);
      expect(results.filter((result) => result.code === 'REVISION_CONFLICT')).toHaveLength(3);
    });

    it('answers parallel retries of one edit with one revision', async () => {
      const { data } = await submit();
      const key = randomUUID();
      const results = await Promise.all(Array.from({ length: 6 }, () => revise(data.reviewId, { overallRating: 3 }, { key })));
      expect(results.map((result) => [result.status, result.data?.revision])).toEqual(Array(6).fill([200, 2]));
    });

    it('writes nothing when the answers are the same', async () => {
      const { data } = await submit();
      expect(await revise(data.reviewId, {})).toMatchObject({ status: 200, data: { revision: 1 } });
      expect(await rows('ReviewOutbox')).toHaveLength(1);
    });

    it('stops at the edit deadline and while editing is off', async () => {
      const { data } = await submit();
      process.env.REVIEW_EDIT_ENABLED = 'false';
      expect(await revise(data.reviewId, { overallRating: 1 })).toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
      process.env.REVIEW_EDIT_ENABLED = 'true';
      const [review] = await rows('Review');
      await reviewTable.put({ ...review, editUntil: new Date().toISOString() });
      expect(await revise(data.reviewId, { overallRating: 1 })).toMatchObject({ status: 409, code: 'REVIEW_EDIT_EXPIRED' });
    });

    it('hides the review from everyone else', async () => {
      const { data } = await submit();
      const missing = await call(customer.handleGetReview, { userId: 'stranger', path: { reviewId: 'missing' } });
      const foreign = await call(customer.handleGetReview, { userId: 'stranger', path: { reviewId: data.reviewId } });
      expect(foreign).toMatchObject({ status: 404, failure: missing.failure });
      expect((await revise(data.reviewId, { overallRating: 1 }, { userId: 'stranger' })).status).toBe(404);
    });
  });

  describe('history', () => {
    it('pages newest first, with tokens that work only for their list and owner', async () => {
      for (let index = 0; index < 3; index += 1) await submit(answers, { facts: addVisit() });
      const first = await call(customer.handleListReviews, { userId, query: { limit: '2' } });
      const second = await call(customer.handleListReviews, { userId, query: { limit: '2', nextToken: first.data.nextToken } });
      const all = [...first.data.items, ...second.data.items];
      expect(new Set(all.map((item) => item.reviewId)).size).toBe(3);
      expect(all.map((item) => item.createdAt)).toEqual(all.map((item) => item.createdAt).sort().reverse());
      expect(second.data.nextToken).toBeUndefined();
      expect(first.raw).not.toMatch(/secret|vendor|completionDisputed|CUSTOMER#/i);

      const query = { nextToken: first.data.nextToken };
      expect((await call(customer.handleListReviews, { userId: 'stranger', query })).status).toBe(400);
      expect((await call(customer.handleListServiceIssues, { userId, query })).status).toBe(400);
      expect((await call(customer.handleListReviews, { userId, query: { nextToken: `x${query.nextToken}` } })).status).toBe(400);
      expect((await call(customer.handleListReviews, { userId, query: { limit: '101' } })).status).toBe(400);
    });
  });

  describe('service issues', () => {
    it('opens a case without a review, for a missed visit and long after the deadline', async () => {
      const missed = addVisit({ status: 'MISSED', completedAt: undefined });
      const old = addVisit({ completedAt: hoursAgo(2000) });
      expect(await report('SERVICE_NOT_PERFORMED', { facts: missed })).toMatchObject({ status: 201, data: { status: 'open', addedToExisting: false } });
      expect((await report('VEHICLE_DAMAGE', { facts: old })).status).toBe(201);
      expect((await rows('QualityCase')).map((row) => row.severity)).toEqual(['critical', 'critical']);
      expect(await rows('Review')).toEqual([]);
    });

    it('joins reports about one problem, keeps damage apart, and hides internal fields', async () => {
      const first = await report('WATER_MARKS', { description: 'Marks on the bonnet' });
      const second = await report('LATE_SERVICE', { description: 'Also late' });
      const damage = await report('VEHICLE_DAMAGE');
      expect(second.data).toMatchObject({ caseId: first.data.caseId, addedToExisting: true });
      expect(damage.data.caseId).not.toBe(first.data.caseId);
      const detail = await call(customer.handleGetServiceIssue, { userId, path: { caseId: first.data.caseId } });
      expect(detail.data).toMatchObject({
        issueCodes: ['WATER_MARKS', 'LATE_SERVICE'],
        reports: [{ issueCode: 'WATER_MARKS', description: 'Marks on the bonnet' }, { issueCode: 'LATE_SERVICE', description: 'Also late' }],
      });
      expect(JSON.stringify(detail.data)).not.toMatch(/secret|vendor|severity|incidentGroup|customerUserId/i);
      expect((await call(customer.handleGetServiceIssue, { userId: 'stranger', path: { caseId: first.data.caseId } })).status).toBe(404);
      expect((await call(customer.handleListServiceIssues, { userId })).data.items).toHaveLength(2);
      const events = await rows('ReviewOutbox');
      expect(events.map((event) => event.eventType).sort()).toEqual(['QualityCase.Opened', 'QualityCase.Opened', 'QualityCase.ReportAdded']);
      expect(JSON.stringify(events)).not.toMatch(/bonnet|Also late/);
    });

    it('keeps every parallel report in one case', async () => {
      const results = await Promise.all(Array.from({ length: 6 }, (_, index) => report('OTHER_ISSUE', { description: `Report ${index}` })));
      expect(results.map((result) => result.status)).toEqual(Array(6).fill(201));
      const cases = await rows('QualityCase');
      expect(cases).toHaveLength(1);
      expect(cases[0]).toMatchObject({ reportCount: 6, version: 6 });
      expect(await rows('QualityCaseAction', cases[0].caseId as string)).toHaveLength(6);
    });

    it('reopens a resolved case', async () => {
      await report('WATER_MARKS');
      const [record] = await rows('QualityCase');
      await reviewTable.put({ ...record, status: 'resolved' });
      expect((await report('WATER_MARKS')).data).toMatchObject({ status: 'reopened', addedToExisting: true });
    });

    it('stops at the daily limit, also in parallel, and refuses a future visit', async () => {
      const results = await Promise.all(Array.from({ length: 12 }, () => report('OTHER_ISSUE')));
      expect(results.filter((result) => result.status === 201)).toHaveLength(10);
      expect(results.filter((result) => result.code === 'ISSUE_LIMIT_REACHED').map((result) => result.status)).toEqual([429, 429]);
      const other = `user-${randomUUID()}`;
      const future = addVisit({ customerId: other, status: 'SCHEDULED', serviceLocalDate: '2099-01-01', completedAt: undefined });
      expect(await report('LATE_SERVICE', { facts: future, userId: other })).toMatchObject({ status: 409, code: 'ISSUE_NOT_REPORTABLE' });
    });
  });

  describe('administration', () => {
    const create = async (scope: object, content: object = SEED_TEMPLATES.exterior) =>
      (await call(admin.handleCreateTemplate, { ...asAdmin, body: { name: 'Test', scope, content } })).data;
    const publish = (templateId: string, expectedRevision: number, effectiveFrom?: string) =>
      call(admin.handlePublishTemplate, { ...asAdmin, path: { templateId }, body: { expectedRevision, ...(effectiveFrom ? { effectiveFrom } : {}) } });
    const templateOf = async (facts: VisitFacts) => (await context(facts)).data.template.templateId;

    it('is closed to everyone but administrators', async () => {
      for (const handler of Object.values(admin)) {
        for (const roles of [['customer'], ['vendor'], ['staff']]) {
          expect((await call(handler, { userId, roles, body: {} })).status).toBe(403);
        }
      }
    });

    it('uses the most specific template, and falls back when it is archived', async () => {
      const packageId = randomUUID();
      const facts = () => addVisit({ packageId, completedAt: new Date().toISOString() });
      expect(await templateOf(facts())).toBe('TPL-SEED-GLOBAL');

      const wide = await create({ packageId });
      const narrow = await create({ packageId, communityId: 'community-1' });
      const before = facts();
      await context(before);
      expect((await publish(wide.templateId, 1)).status).toBe(200);
      expect(await templateOf(facts())).toBe(wide.templateId);
      expect((await publish(narrow.templateId, 1)).status).toBe(200);
      expect(await templateOf(facts())).toBe(narrow.templateId);
      // A visit that already has its form keeps it.
      expect(await templateOf(before)).toBe('TPL-SEED-GLOBAL');

      process.env.DYNAMIC_TEMPLATES_ENABLED = 'false';
      expect(await templateOf(facts())).toBe('TPL-SEED-GLOBAL');
      process.env.DYNAMIC_TEMPLATES_ENABLED = 'true';

      const archived = await call(admin.handleArchiveTemplate, { ...asAdmin, path: { templateId: narrow.templateId }, body: { expectedRevision: 1 } });
      expect(archived).toMatchObject({ status: 200, data: { status: 'archived' } });
      expect(await templateOf(facts())).toBe(wide.templateId);
    });

    it('keeps a visit on the form that applied when it was completed', async () => {
      const packageId = randomUUID();
      const template = await create({ packageId });
      await publish(template.templateId, 1);
      expect(await templateOf(addVisit({ packageId, completedAt: hoursAgo(1) }))).toBe('TPL-SEED-GLOBAL');
    });

    it('never changes a published version', async () => {
      const template = await create({ packageId: randomUUID() });
      await publish(template.templateId, 1);
      const path = { templateId: template.templateId, version: '1' };
      const first = await call(admin.handleGetTemplateVersion, { ...asAdmin, path });
      const draft = { ...SEED_TEMPLATES.exterior, overallLabel: { 'en-IN': 'New question?' } };
      const saved = await call(admin.handleSaveTemplateDraft, { ...asAdmin, path: { templateId: template.templateId }, body: { expectedRevision: 1, content: draft } });
      expect(saved.data).toMatchObject({ draftRevision: 2, latestVersion: 1 });
      expect((await publish(template.templateId, 2)).data).toMatchObject({ version: 2, overallLabel: { 'en-IN': 'New question?' } });
      expect((await call(admin.handleGetTemplateVersion, { ...asAdmin, path })).data).toEqual(first.data);
      expect(await publish(template.templateId, 2)).toMatchObject({ status: 409, code: 'TEMPLATE_STATE_INVALID' });
    });

    it('publishes once when two administrators publish together, and one template per scope', async () => {
      const packageId = randomUUID();
      const template = await create({ packageId });
      const results = await Promise.all([1, 2, 3].map(() => publish(template.templateId, 1)));
      expect(results.map((result) => result.status).sort()).toEqual([200, 409, 409]);
      const rival = await create({ packageId });
      expect(await publish(rival.templateId, 1)).toMatchObject({ status: 409, code: 'TEMPLATE_SCOPE_TAKEN' });
      expect(await publish(rival.templateId, 9)).toMatchObject({ status: 409, code: 'REVISION_CONFLICT' });
    });

    it('refuses a start in the past, a start that is taken, and archiving the global template', async () => {
      const template = await create({ packageId: randomUUID() });
      expect(await publish(template.templateId, 1, hoursAgo(1))).toMatchObject({ status: 400, code: 'EFFECTIVE_TIME_INVALID' });
      const start = new Date(Date.now() + 3_600_000).toISOString();
      expect((await publish(template.templateId, 1, start)).status).toBe(200);
      await call(admin.handleSaveTemplateDraft, { ...asAdmin, path: { templateId: template.templateId }, body: { expectedRevision: 1, content: SEED_TEMPLATES.full } });
      expect(await publish(template.templateId, 2, start)).toMatchObject({ status: 400, code: 'EFFECTIVE_TIME_INVALID' });
      const archive = await call(admin.handleArchiveTemplate, { ...asAdmin, path: { templateId: 'TPL-SEED-GLOBAL' }, body: { expectedRevision: 1 } });
      expect(archive).toMatchObject({ status: 409, code: 'TEMPLATE_STATE_INVALID' });
    });

    it('fixes the policy of a visit when it opens', async () => {
      const communityId = `community-${randomUUID()}`;
      const opened = addVisit({ communityId, completedAt: hoursAgo(1) });
      await context(opened);
      const values = { reviewWindowHours: 24, editWindowHours: 0, maxTags: 1, maxCommentLength: 10, maxIssueReportsPerDay: 1 };
      const save = (expectedVersion: number, body: object = {}) =>
        call(admin.handleSavePolicy, { ...asAdmin, body: { communityId, expectedVersion, values, ...body } });
      expect((await save(0)).data).toMatchObject({ version: 1, values });
      expect(await save(0)).toMatchObject({ status: 409, code: 'REVISION_CONFLICT' });
      expect((await save(1, { values: { ...values, reviewWindowHours: 1 } })).status).toBe(400);
      expect((await call(admin.handleGetPolicy, { ...asAdmin, query: { communityId } })).data).toMatchObject({ latestVersion: 1, effective: { version: 1 } });

      const later = addVisit({ communityId, completedAt: new Date().toISOString() });
      const deadline = async (facts: VisitFacts) => Date.parse((await context(facts)).data.eligibility.expiresAt) - Date.parse(facts.completedAt!);
      expect(await deadline(later)).toBe(24 * 3_600_000);
      expect(await deadline(opened)).toBe(168 * 3_600_000);
    });

    it('keeps an audit entry for every change', async () => {
      const template = await create({ packageId: randomUUID() });
      await publish(template.templateId, 1);
      const audit = await rows('ReviewAudit', template.templateId);
      expect(audit.map((row) => [row.action, row.actorUserId]).sort()).toEqual([['templateCreated', 'admin-1'], ['templatePublished', 'admin-1']]);
    });

    it('seeds once and never overwrites later edits', async () => {
      const again = await runSeed({ apply: true, serviceMap: 'Exterior-Wash=exterior' });
      expect(again.templates.map((item) => item.action)).toEqual(['kept', 'published']);
      expect((await runSeed({ apply: true, serviceMap: 'exterior-wash=exterior' })).templates.map((item) => item.action)).toEqual(['kept', 'kept']);
      expect(await templateOf(addVisit())).toBe('TPL-SEED-SERVICE-exterior-wash');
      await expect(runSeed({ apply: false, serviceMap: 'x=unknown' })).rejects.toThrow('--service-map');
    });
  });

  it('keeps the deadline exact to the millisecond', async () => {
    const record = (await getEligibilityService().project(visit))!;
    expect(Date.parse(record.expiresAt) - Date.parse(visit.completedAt!)).toBe(168 * 3_600_000);
    expect((await getReviewsRepository().listPending(userId, { limit: 5, now: record.expiresAt })).items).toEqual([]);
    const justBefore = new Date(Date.parse(record.expiresAt) - 1).toISOString();
    expect((await getReviewsRepository().listPending(userId, { limit: 5, now: justBefore })).items).toHaveLength(1);
  });
});
