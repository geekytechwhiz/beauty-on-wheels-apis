import { REVIEW_REVISED_EVENT_TYPE, REVIEW_SUBMITTED_EVENT_TYPE, type ReviewChangePayload } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { EntityIdGenerator, NotFoundError } from '@api-hub/utils';

import { flags } from '../configs/env.config';
import { ELIGIBILITY_STATE, EVENT_ORIGIN, REVIEW_STATUS, SUBJECT_TYPE, type Locale } from '../domain/constants';
import { canReportIssue, editDeadline, effectiveState } from '../domain/eligibility';
import { REVIEW_ERROR, ReviewError } from '../domain/errors';
import type { EligibilityRecord, ExecutionSnapshot, ReviewAnswers, ReviewRecord } from '../domain/models';
import { assertAnswers, renderTemplate } from '../domain/templates';
import { ReviewsRepository, getReviewsRepository } from '../repositories/reviews.repository';
import { idempotentCommand } from '../repositories/table.repository';
import { ConfigurationService, getConfigurationService, type Actor } from './configuration.service';
import { EligibilityService, getEligibilityService } from './eligibility.service';

const logger = createLogger({ service: 'reviews', redactPII: true });

export interface ReviewReceipt {
  reviewId: string;
  revision: number;
  state: string;
  createdAt: string;
  editUntil: string;
  caseEvaluationStatus: 'pending';
}

export class ReviewsService {
  constructor(
    private readonly eligibility: EligibilityService = getEligibilityService(),
    private readonly configuration: ConfigurationService = getConfigurationService(),
    private readonly reviews: ReviewsRepository = getReviewsRepository(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Everything the review form needs. Also creates the eligibility when the event has not arrived. */
  async context(customerId: string, input: { planId: string; visitId: string; locale: Locale }) {
    const facts = await this.eligibility.visitOf(customerId, input.planId, input.visitId);
    const record = await this.eligibility.project(facts);
    const review = record?.reviewId ? await this.reviews.getReview(record.reviewId) : null;
    const now = this.clock();
    const state = effectiveState(record, now);
    const communityId = record?.snapshot.communityId ?? facts.communityId;
    const showForm = record && (state === ELIGIBILITY_STATE.ELIGIBLE || review);
    const template = showForm ? await this.configuration.getVersion(record.templateId, record.templateVersion) : null;
    return {
      subject: { type: SUBJECT_TYPE.PACKAGE_VISIT, planId: facts.planId, visitId: facts.visitId },
      service: {
        label: facts.serviceName,
        vehicleLabel: facts.vehicleLabel,
        completedAt: record?.snapshot.completedAt ?? facts.completedAt,
        serviceLocalDate: facts.serviceLocalDate,
        visitWindowLabel: facts.visitWindowLabel,
        validationStatus: facts.validationStatus,
      },
      eligibility: {
        state,
        expiresAt: record?.expiresAt,
        canSubmit: state === ELIGIBILITY_STATE.ELIGIBLE && flags.reviewWriteEnabled(communityId),
        canReportIssue: canReportIssue(facts, now) && flags.qualityCaseEnabled(communityId),
      },
      template: template
        ? renderTemplate(template, record!.snapshot.deliveredServiceCodes, input.locale, record!.policy.values)
        : null,
      existingReview: review ? toCustomerReview(review, now) : null,
    };
  }

  async listPending(customerId: string, input: { limit: number; after?: string }) {
    const page = await this.reviews.listPending(customerId, { ...input, now: this.clock().toISOString() });
    return {
      items: page.items.map((record) => ({
        subject: subjectOf(record.snapshot),
        service: serviceOf(record.snapshot),
        expiresAt: record.expiresAt,
        canSubmit: flags.reviewWriteEnabled(record.snapshot.communityId),
      })),
      next: page.next,
    };
  }

  async list(customerId: string, input: { limit: number; after?: string }) {
    const page = await this.reviews.listReviews(customerId, input);
    const now = this.clock();
    return { items: page.items.map((review) => toCustomerReview(review, now)), next: page.next };
  }

  async get(customerId: string, reviewId: string) {
    return toCustomerReview(await this.ownReview(customerId, reviewId), this.clock());
  }

  async submit(actor: Actor, input: { planId: string; visitId: string; answers: ReviewAnswers }): Promise<ReviewReceipt> {
    const command = idempotentCommand(actor.userId, 'submitReview', actor.idempotencyKey, input);
    return this.reviews.runOnce<ReviewReceipt>(command, async () => {
      const facts = await this.eligibility.visitOf(actor.userId, input.planId, input.visitId);
      const eligibility = await this.eligibility.project(facts);
      const now = this.clock();
      this.assertCanSubmit(eligibility, now);
      const { snapshot, policy } = eligibility;
      if (!flags.reviewWriteEnabled(snapshot.communityId)) {
        throw new ReviewError(REVIEW_ERROR.FEATURE_DISABLED, 'Reviews are not open yet');
      }
      const template = await this.configuration.getVersion(eligibility.templateId, eligibility.templateVersion);
      assertAnswers(input.answers, template, snapshot.deliveredServiceCodes, policy.values);

      const createdAt = now.toISOString();
      const review: ReviewRecord = {
        ...input.answers,
        reviewId: EntityIdGenerator.ReviewId(),
        subjectKey: eligibility.subjectKey,
        customerUserId: actor.userId,
        revision: 1,
        status: REVIEW_STATUS.SUBMITTED,
        snapshot,
        policyScopeKey: policy.scopeKey,
        policyVersion: policy.version,
        completionDisputed: eligibility.completionDisputed,
        createdAt,
        updatedAt: createdAt,
        editUntil: editDeadline(createdAt, eligibility.expiresAt, policy.values),
      };
      const receipt = toReceipt(review);
      await this.reviews.commit([
        this.reviews.saveEligibilityItem(
          { ...eligibility, state: ELIGIBILITY_STATE.REVIEWED, reviewId: review.reviewId, updatedAt: createdAt },
          eligibility,
        ),
        ...this.reviews.createReviewItems(review),
        this.reviews.outboxPut({ eventType: REVIEW_SUBMITTED_EVENT_TYPE, payload: eventPayload(review) }, actor.correlationId, now),
        this.reviews.rememberResult(command, receipt, now),
      ]);
      logger.info({ event: 'review_submitted', reviewId: review.reviewId, visitId: input.visitId });
      return receipt;
    });
  }

  /** Replaces all answers. The first submission time and the template stay the same. */
  async revise(actor: Actor, input: { reviewId: string; expectedRevision: number; answers: ReviewAnswers }): Promise<ReviewReceipt> {
    const command = idempotentCommand(actor.userId, 'reviseReview', actor.idempotencyKey, input);
    return this.reviews.runOnce<ReviewReceipt>(command, async () => {
      const current = await this.ownReview(actor.userId, input.reviewId);
      if (!flags.reviewEditEnabled(current.snapshot.communityId)) {
        throw new ReviewError(REVIEW_ERROR.FEATURE_DISABLED, 'Editing reviews is not available');
      }
      const now = this.clock();
      if (!isEditable(current, now)) throw new ReviewError(REVIEW_ERROR.REVIEW_EDIT_EXPIRED, 'This review can no longer be edited');
      if (current.revision !== input.expectedRevision) {
        throw new ReviewError(REVIEW_ERROR.REVISION_CONFLICT, 'This review was changed somewhere else. Reload it and try again.');
      }
      const [template, eligibility] = await Promise.all([
        this.configuration.getVersion(current.templateId, current.templateVersion),
        this.reviews.getEligibility(current.subjectKey),
      ]);
      if (!eligibility) throw new NotFoundError('Review not found');
      assertAnswers(input.answers, template, current.snapshot.deliveredServiceCodes, eligibility.policy.values);
      if (sameAnswers(current, input.answers)) return toReceipt(current);

      const next: ReviewRecord = { ...current, ...input.answers, comment: input.answers.comment, revision: current.revision + 1, updatedAt: now.toISOString() };
      const receipt = toReceipt(next);
      await this.reviews.commit([
        ...this.reviews.saveRevisionItems(next, current),
        this.reviews.outboxPut({ eventType: REVIEW_REVISED_EVENT_TYPE, payload: eventPayload(next) }, actor.correlationId, now),
        this.reviews.rememberResult(command, receipt, now),
      ]);
      logger.info({ event: 'review_revised', reviewId: next.reviewId, revision: next.revision });
      return receipt;
    });
  }

  private assertCanSubmit(record: EligibilityRecord | null, now: Date): asserts record is EligibilityRecord {
    switch (effectiveState(record, now)) {
      case ELIGIBILITY_STATE.ELIGIBLE:
        return;
      case ELIGIBILITY_STATE.REVIEWED:
        throw new ReviewError(REVIEW_ERROR.REVIEW_ALREADY_EXISTS, 'This visit already has a review');
      case ELIGIBILITY_STATE.EXPIRED:
        throw new ReviewError(REVIEW_ERROR.REVIEW_EXPIRED, 'The time to review this visit has passed');
      default:
        throw new ReviewError(REVIEW_ERROR.REVIEW_NOT_ELIGIBLE, 'This visit cannot be reviewed');
    }
  }

  private async ownReview(customerId: string, reviewId: string): Promise<ReviewRecord> {
    const review = await this.reviews.getReview(reviewId);
    if (!review || review.customerUserId !== customerId) throw new NotFoundError('Review not found');
    return review;
  }
}

function isEditable(review: ReviewRecord, now: Date): boolean {
  return review.status === REVIEW_STATUS.SUBMITTED && now.getTime() < Date.parse(review.editUntil);
}

/** The order of ratings and tags has no meaning. */
function sameAnswers(a: ReviewAnswers, b: ReviewAnswers): boolean {
  const normalized = (answers: ReviewAnswers) =>
    JSON.stringify([
      answers.overallRating,
      answers.parameterRatings.map((item) => `${item.questionId}:${item.rating}`).sort(),
      [...answers.feedbackTagIds].sort(),
      answers.comment ?? null,
    ]);
  return normalized(a) === normalized(b);
}

const subjectOf = (snapshot: ExecutionSnapshot) => ({
  type: SUBJECT_TYPE.PACKAGE_VISIT, planId: snapshot.planId, visitId: snapshot.visitId,
});

/** Vendor, crew and staff are left out on purpose. */
const serviceOf = (snapshot: ExecutionSnapshot) => ({
  label: snapshot.serviceLabel,
  vehicleLabel: snapshot.vehicleLabel,
  completedAt: snapshot.completedAt,
  serviceLocalDate: snapshot.serviceLocalDate,
  visitWindowLabel: snapshot.visitWindowLabel,
});

function toCustomerReview(review: ReviewRecord, now: Date) {
  return {
    reviewId: review.reviewId,
    revision: review.revision,
    state: review.status,
    subject: subjectOf(review.snapshot),
    service: serviceOf(review.snapshot),
    templateId: review.templateId,
    templateVersion: review.templateVersion,
    overallRating: review.overallRating,
    parameterRatings: review.parameterRatings,
    feedbackTagIds: review.feedbackTagIds,
    comment: review.comment,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    editUntil: review.editUntil,
    canEdit: isEditable(review, now) && flags.reviewEditEnabled(review.snapshot.communityId),
  };
}

function toReceipt(review: ReviewRecord): ReviewReceipt {
  const { reviewId, revision, status, createdAt, editUntil } = review;
  return { reviewId, revision, state: status, createdAt, editUntil, caseEvaluationStatus: 'pending' };
}

function eventPayload(review: ReviewRecord): ReviewChangePayload {
  return {
    reviewId: review.reviewId,
    revision: review.revision,
    subjectType: SUBJECT_TYPE.PACKAGE_VISIT,
    planId: review.snapshot.planId,
    visitId: review.snapshot.visitId,
    customerId: review.customerUserId,
    vendorId: review.snapshot.vendorId,
    occurredAt: review.updatedAt,
    origin: EVENT_ORIGIN.LIVE,
  };
}

let service: ReviewsService | undefined;

export function getReviewsService(): ReviewsService {
  service ??= new ReviewsService();
  return service;
}
