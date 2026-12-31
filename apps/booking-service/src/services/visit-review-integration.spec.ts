/* eslint-disable mvrx/no-direct-dynamodb -- test-only: builds stream records */
import { publishEvent } from '@api-hub/event-platform';
import { marshall } from '@aws-sdk/util-dynamodb';

import { visitCompletedOutbox, visitCompletionReviewedOutbox } from '../domain/visit-events';
import { handleBookingConfirmedEvent } from '../handlers/booking-confirmed-event';
import { mapLegacyReview, reportPlanVisitReviews } from '../scripts/report-plan-visit-reviews';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { ReviewsService } from './reviews.service';
import { actualStaffIds } from './visit-execution-snapshot.service';

jest.mock('@api-hub/event-platform', () => ({
  ...jest.requireActual('@api-hub/event-platform'),
  publishEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../events/configure-booking-event-platform', () => ({ ensureBookingEventPlatform: jest.fn() }));

const visit = {
  visitId: 'visit-1', planId: 'plan-1', customerId: 'customer-1', vendorId: 'vendor-1', version: 4,
  completedAt: '2026-01-05T04:00:00.000Z', updatedAt: '2026-01-05T04:00:00.000Z', validationStatus: 'APPROVED',
} as PackageVisitRecord & { completedAt: string };

describe('visit outbox', () => {
  it('publishes both changes with a stable event id', async () => {
    const items = [visitCompletedOutbox(visit), visitCompletionReviewedOutbox(visit)];
    await handleBookingConfirmedEvent({
      Records: items.map((item) => ({ eventName: 'INSERT', dynamodb: { NewImage: marshall(item) } })),
    } as never);
    const calls = (publishEvent as jest.Mock).mock.calls;
    expect(calls.map(([, payload, options]) => [options.eventId, payload.aggregateVersion, payload.decision])).toEqual([
      ['PackageVisit.Completed:visit-1:4', 4, undefined],
      ['PackageVisit.CompletionReviewed:visit-1:4', 4, 'approved'],
    ]);
    for (const [schema, payload] of calls) expect(() => schema.parse(payload)).not.toThrow();
  });
});

describe('who worked on a visit', () => {
  const crewAssignment = { crewId: 'crew-1', assignedStaffIds: ['staff-1', 'staff-2', 'staff-3'], assignedAt: '', assignedBy: '' };

  it('counts started places and crew members who started or finished it', () => {
    expect(actualStaffIds({
      crewAssignment, startedBy: 'staff-2', completedBy: 'manager-1',
      claims: [{ staffId: 'staff-1' }, { staffId: 'staff-3', expiresAt: '2026-01-05T05:00:00.000Z' }],
    } as never)).toEqual(['staff-1', 'staff-2']);
  });

  it('stays empty when nothing is recorded', () => {
    expect(actualStaffIds({ crewAssignment, completedBy: 'manager-1' } as never)).toEqual([]);
  });
});

describe('review ownership', () => {
  const saved = process.env.PLAN_VISIT_REVIEW_OWNER;
  afterEach(() => {
    if (saved === undefined) delete process.env.PLAN_VISIT_REVIEW_OWNER;
    else process.env.PLAN_VISIT_REVIEW_OWNER = saved;
  });
  const request = {
    pathParameters: { planId: 'plan-1', visitId: 'visit-1' }, body: { rating: 5 }, context: { authContext: { userId: 'customer-1', roles: [] } },
  } as never;
  const service = () => {
    const reviews = { getReviewForVisit: jest.fn().mockResolvedValue(null), createVisitReview: jest.fn() };
    const plans = { getPlan: jest.fn().mockResolvedValue({ customerId: 'customer-1' }), getVisit: jest.fn().mockResolvedValue({ status: 'COMPLETED', vendorId: 'vendor-1' }) };
    return { reviews, service: new ReviewsService(reviews as never, {} as never, plans as never) };
  };

  it('accepts visit reviews as before by default', async () => {
    delete process.env.PLAN_VISIT_REVIEW_OWNER;
    const { reviews, service: subject } = service();
    await expect(subject.submitPlanVisit(request)).resolves.toMatchObject({ rating: 5, visitId: 'visit-1' });
    expect(reviews.createVisitReview).toHaveBeenCalledTimes(1);
  });

  it('refuses new visit reviews once the review service owns them', async () => {
    process.env.PLAN_VISIT_REVIEW_OWNER = 'reviewService';
    const { reviews, service: subject } = service();
    await expect(subject.submitPlanVisit(request)).rejects.toMatchObject({ statusCode: 409, code: 'REVIEW_MOVED' });
    expect(reviews.createVisitReview).not.toHaveBeenCalled();
  });
});

describe('report on stored visit reviews', () => {
  const stored = {
    reviewId: 'review-1', planId: 'plan-1', visitId: 'visit-1', customerId: 'customer-1', vendorId: 'vendor-1',
    rating: 4, comment: 'Good', submittedAt: '2026-01-05T04:00:00Z', highlightIds: ['quality'],
  };

  it('maps a visit review and keeps its time, text and highlights', () => {
    expect(mapLegacyReview(stored)).toEqual({
      kind: 'importable',
      notes: [],
      review: {
        reviewId: 'review-1', planId: 'plan-1', visitId: 'visit-1', customerUserId: 'customer-1', overallRating: 4,
        comment: 'Good', legacyHighlightIds: ['quality'], createdAt: '2026-01-05T04:00:00.000Z', origin: 'backfill',
      },
    });
    expect(mapLegacyReview({ ...stored, comment: 'x'.repeat(1500) })).toMatchObject({ kind: 'importable', notes: ['commentLongerThanNewLimit'] });
  });

  it('counts every page, leaves one-time bookings out, and prints no comment', async () => {
    const pages = [
      { Items: [stored, { ...stored, visitId: undefined, bookingId: 'booking-1' }], LastEvaluatedKey: { PK: 'x' } },
      { Items: [{ ...stored, reviewId: 'review-2', rating: 9 }] },
    ];
    const send = jest.fn(async () => pages.shift());
    const report = await reportPlanVisitReviews('table', { send } as never);
    expect(report).toEqual({ importable: 1, oneTimeBookings: 1, notes: {}, invalid: [{ reviewId: 'review-2', reason: 'ratingOutOfRange' }] });
    expect(JSON.stringify(report)).not.toContain('Good');
  });
});
