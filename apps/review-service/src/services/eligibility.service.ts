import { createLogger } from '@api-hub/observability';
import { NotFoundError } from '@api-hub/utils';

import { ELIGIBILITY_STATE } from '../domain/constants';
import { addHours, isCompletionDisputed, isReviewable, storedState, toExecutionSnapshot } from '../domain/eligibility';
import { packageVisitSubject } from '../domain/keys';
import type { EligibilityRecord, VisitFacts } from '../domain/models';
import { BookingVisitsClient, type VisitAuthority } from '../integrations/booking-visits.client';
import { withOptimisticRetry } from '../repositories/contention';
import { ReviewsRepository, getReviewsRepository } from '../repositories/reviews.repository';
import { ConfigurationService, getConfigurationService } from './configuration.service';

const logger = createLogger({ service: 'review-eligibility', redactPII: true });

/**
 * Keeps one eligibility row per visit in step with Booking. The event consumer, the review form and
 * the submit all run the same projection, so late, repeated or lost events end in the same state.
 */
export class EligibilityService {
  constructor(
    private readonly authority: VisitAuthority = new BookingVisitsClient(),
    private readonly reviews: ReviewsRepository = getReviewsRepository(),
    private readonly configuration: ConfigurationService = getConfigurationService(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** The visit as Booking has it now. Another customer's visit looks the same as a missing one. */
  async visitOf(customerId: string, planId: string, visitId: string): Promise<VisitFacts> {
    const facts = await this.authority.getVisit(planId, visitId);
    if (!facts || facts.customerId !== customerId) throw new NotFoundError('Visit not found');
    return facts;
  }

  /** For events. The event only names the visit; Booking is asked what is true. */
  async projectVisit(planId: string, visitId: string, minimumVersion: number): Promise<EligibilityRecord | null> {
    const facts = await this.authority.getVisit(planId, visitId);
    if (!facts || facts.sourceVersion < minimumVersion) {
      throw new Error('Booking does not show the announced visit version yet');
    }
    return this.project(facts);
  }

  /** Null while the visit cannot be reviewed: not completed, or not paid. */
  async project(facts: VisitFacts): Promise<EligibilityRecord | null> {
    return withOptimisticRetry(async () => {
      const current = await this.reviews.getEligibility(packageVisitSubject(facts.visitId));
      if (current) return this.advance(current, facts);
      if (!isReviewable(facts)) return null;
      return this.open(facts);
    });
  }

  private async open(facts: VisitFacts & { completedAt: string }): Promise<EligibilityRecord> {
    const snapshot = toExecutionSnapshot(facts);
    const [policy, template] = await Promise.all([
      this.configuration.policyFor(snapshot.communityId, snapshot.completedAt),
      this.configuration.templateFor(snapshot),
    ]);
    const nowIso = this.clock().toISOString();
    const record: EligibilityRecord = {
      subjectKey: packageVisitSubject(facts.visitId),
      customerUserId: facts.customerId,
      state: storedState(facts),
      snapshot,
      sourceVersion: facts.sourceVersion,
      validationStatus: facts.validationStatus,
      completionDisputed: isCompletionDisputed(facts),
      templateId: template.templateId,
      templateVersion: template.version,
      policy,
      expiresAt: addHours(snapshot.completedAt, policy.values.reviewWindowHours),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await this.reviews.commit([this.reviews.createEligibilityItem(record)]);
    logger.info({ event: 'review_eligibility_opened', visitId: facts.visitId, state: record.state });
    return record;
  }

  /** Only validation, dispute and state move. The deadline, template, policy and crew stay as they were. */
  private async advance(current: EligibilityRecord, facts: VisitFacts): Promise<EligibilityRecord> {
    const reviewedInBooking = Boolean(facts.bookingReviewId) && current.state !== ELIGIBILITY_STATE.REVIEWED;
    if (facts.sourceVersion < current.sourceVersion) return current;
    if (facts.sourceVersion === current.sourceVersion && !reviewedInBooking) return current;

    const next: EligibilityRecord = {
      ...current,
      state: storedState(facts, current.reviewId),
      sourceVersion: facts.sourceVersion,
      validationStatus: facts.validationStatus,
      completionDisputed: isCompletionDisputed(facts),
      updatedAt: this.clock().toISOString(),
    };
    const annotate = current.reviewId && next.completionDisputed !== current.completionDisputed;
    await this.reviews.commit([
      this.reviews.saveEligibilityItem(next, current),
      ...(annotate ? [this.reviews.markDisputedItem(current.reviewId!, next.completionDisputed)] : []),
    ]);
    logger.info({ event: 'review_eligibility_updated', visitId: facts.visitId, state: next.state, sourceVersion: next.sourceVersion });
    return next;
  }
}

let service: EligibilityService | undefined;

export function getEligibilityService(): EligibilityService {
  service ??= new EligibilityService();
  return service;
}
