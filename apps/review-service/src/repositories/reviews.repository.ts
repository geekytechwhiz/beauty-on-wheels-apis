import { ELIGIBILITY_STATE, ENTITY } from '../domain/constants';
import { gsi1, keys } from '../domain/keys';
import type { EligibilityRecord, ReviewRecord } from '../domain/models';
import { TableRepository, type TransactItem } from './table.repository';

/** Only a review that can still be written is in the pending index; the attributes are absent otherwise. */
function eligibilityItem(record: EligibilityRecord) {
  if (record.state !== ELIGIBILITY_STATE.ELIGIBLE) return record;
  return {
    ...record,
    GSI1PK: gsi1.pending(record.customerUserId),
    GSI1SK: gsi1.sort(record.expiresAt, record.snapshot.visitId),
  };
}

function reviewItem(record: ReviewRecord) {
  return { ...record, GSI1PK: gsi1.reviews(record.customerUserId), GSI1SK: gsi1.sort(record.createdAt, record.reviewId) };
}

export class ReviewsRepository extends TableRepository {
  getEligibility(subjectKey: string): Promise<EligibilityRecord | null> {
    return this.read<EligibilityRecord>(keys.eligibility(subjectKey));
  }

  getReview(reviewId: string): Promise<ReviewRecord | null> {
    return this.read<ReviewRecord>(keys.review(reviewId));
  }

  createEligibilityItem(record: EligibilityRecord): TransactItem {
    return this.putNew(keys.eligibility(record.subjectKey), ENTITY.ELIGIBILITY, eligibilityItem(record));
  }

  /** Fails when the visit changed, or was reviewed, since `previous` was read. */
  saveEligibilityItem(next: EligibilityRecord, previous: EligibilityRecord): TransactItem {
    const { sourceVersion, state } = previous;
    return this.putIfUnchanged(keys.eligibility(next.subjectKey), ENTITY.ELIGIBILITY, eligibilityItem(next), { sourceVersion, state });
  }

  /** The subject head has no expiry: it keeps a visit to one review for good. */
  createReviewItems(review: ReviewRecord): TransactItem[] {
    return [
      this.putNew(keys.subjectReview(review.subjectKey), ENTITY.SUBJECT_REVIEW, { reviewId: review.reviewId }),
      this.putNew(keys.review(review.reviewId), ENTITY.REVIEW, reviewItem(review)),
      this.revisionItem(review),
    ];
  }

  /** Also fails when the completion was disputed meanwhile, so an edit never clears that mark. */
  saveRevisionItems(next: ReviewRecord, previous: ReviewRecord): TransactItem[] {
    const { revision, completionDisputed, status } = previous;
    return [
      this.putIfUnchanged(keys.review(next.reviewId), ENTITY.REVIEW, reviewItem(next), { revision, completionDisputed, status }),
      this.revisionItem(next),
    ];
  }

  private revisionItem(review: ReviewRecord): TransactItem {
    const { reviewId, revision, templateId, templateVersion, overallRating, parameterRatings, feedbackTagIds, comment, updatedAt } = review;
    return this.putNew(keys.revision(reviewId, revision), ENTITY.REVIEW_REVISION, {
      reviewId, revision, templateId, templateVersion, overallRating, parameterRatings, feedbackTagIds, comment, submittedAt: updatedAt,
    });
  }

  /** Annotates the review without touching the customer's answers or revision. */
  markDisputedItem(reviewId: string, completionDisputed: boolean): TransactItem {
    return {
      Update: {
        TableName: this.table,
        Key: keys.review(reviewId),
        UpdateExpression: 'SET completionDisputed = :disputed',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeValues: { ':disputed': completionDisputed },
      },
    };
  }

  /** Soonest deadline first. `~` sorts after every id, so a deadline equal to `now` is left out. */
  listPending(customerId: string, input: { now: string; limit: number; after?: string }) {
    const notExpired = gsi1.sort(input.now, '~');
    const after = input.after && input.after > notExpired ? input.after : undefined;
    return this.indexPage<EligibilityRecord>({
      partition: gsi1.pending(customerId), limit: input.limit, ascending: true, after, greaterThan: notExpired,
    });
  }

  listReviews(customerId: string, input: { limit: number; after?: string }) {
    return this.indexPage<ReviewRecord>({ partition: gsi1.reviews(customerId), ...input });
  }
}

let repository: ReviewsRepository | undefined;

export function getReviewsRepository(): ReviewsRepository {
  repository ??= new ReviewsRepository();
  return repository;
}
