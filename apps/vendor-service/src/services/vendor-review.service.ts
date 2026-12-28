import { randomUUID } from 'crypto';

import { createLogger } from '@api-hub/observability';
import {
  ConditionalWriteConflictError,
  ConflictError,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';

import { DOCUMENT_STATUS, ONBOARDING_STATUS } from '../domain/onboarding';
import { computeStateFromAggregate, toVendorAggregate } from '../domain/vendor-aggregate';
import { canRequestChanges, isReviewableDocument, toChangeRequestView } from '../domain/vendor-review';
import { toRestrictionView } from '../domain/vendor-restriction';
import { getVendorsRepository, VendorsRepository } from '../repositories/vendors.repository';
import type { RequestVendorChangesRequest, SetVendorRestrictionRequest } from '../schemas/vendor-review.schema';
import type {
  VendorChangeIssueRecord,
  VendorDdbItem,
  VendorDocumentDdbItem,
  VendorRestrictionRecord,
  VendorReviewHistoryDdbItem,
} from '../types/repository.types';
import { VENDOR_REVIEW_HISTORY_ENTITY_TYPE, VendorKeyBuilder } from '../utils/constants/vendor-key-builder';
import { assertAdminAccess, getVendorId } from '../utils/helpers';

/** Platform administrator decisions that do not change the vendor lifecycle status. */
export class VendorReviewService {
  private readonly logger = createLogger({ service: 'vendor-review-service', redactPII: true });

  constructor(
    private readonly vendors: VendorsRepository = getVendorsRepository(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** POST /vendors/{vendorId}/request-changes. Sends a submitted application back with the items to correct. */
  async requestChanges(request: LambdaRequest) {
    const adminId = assertAdminAccess(request);
    const vendor = await this.requireVendor(request);
    if (!canRequestChanges(vendor)) {
      throw new ConflictError('Corrections can be requested only while a submitted application is waiting for review');
    }
    const body = request.body as RequestVendorChangesRequest;
    const requestedAt = this.now().toISOString();
    const aggregate = toVendorAggregate(await this.vendors.queryVendorItems(vendor.vendorId));

    const rejected: VendorDocumentDdbItem[] = [];
    const issues = body.issues.map((input): VendorChangeIssueRecord => {
      const issue = { issueId: randomUUID(), section: input.section, message: input.message };
      if (!input.documentId) return issue;
      const document = aggregate.documents.find((item) => item.documentId === input.documentId);
      if (!document) throw new ValidationError(`Document ${input.documentId} does not belong to this vendor`);
      if (!isReviewableDocument(document)) {
        throw new ValidationError(`Document ${input.documentId} has no confirmed upload to review`);
      }
      rejected.push({
        ...document,
        status: DOCUMENT_STATUS.REJECTED,
        reviewComment: input.message,
        updatedAt: requestedAt,
      });
      return { ...issue, documentId: document.documentId, documentType: document.documentType };
    });

    const documents = aggregate.documents.map(
      (document) => rejected.find((item) => item.documentId === document.documentId) ?? document,
    );
    const computed = computeStateFromAggregate({ ...aggregate, profile: vendor, documents });
    const changeRequest = {
      requestedAt,
      requestedBy: adminId,
      ...(body.note ? { note: body.note } : {}),
      issues,
    };
    const next: VendorDdbItem = {
      ...vendor,
      onboardingStatus: ONBOARDING_STATUS.CHANGES_REQUESTED,
      currentSection: computed.currentSection,
      completedSections: computed.completedSections,
      changeRequest,
      revision: (vendor.revision ?? 0) + 1,
      updatedAt: requestedAt,
    };
    await this.save(vendor, next, [
      ...rejected.map((item) => ({ item: { ...item }, condition: 'exists' as const })),
      this.history(vendor.vendorId, 'changesRequested', adminId, requestedAt, { changeRequest }),
    ]);
    this.logger.info({ event: 'vendor_changes_requested', vendorId: vendor.vendorId, issueCount: issues.length });
    return {
      vendorId: vendor.vendorId,
      onboardingStatus: next.onboardingStatus,
      revision: next.revision,
      changeRequest: toChangeRequestView(next, { documents, bank: aggregate.bank }),
    };
  }

  /** PUT /vendors/{vendorId}/restriction. Sets or replaces the one active restriction of an ACTIVE vendor. */
  async setRestriction(request: LambdaRequest) {
    const adminId = assertAdminAccess(request);
    const vendor = await this.requireVendor(request);
    if (vendor.status !== 'ACTIVE') {
      throw new ConflictError('Only an ACTIVE vendor can be restricted; use the vendor status for a suspension');
    }
    const body = request.body as SetVendorRestrictionRequest;
    const imposedAt = this.now().toISOString();
    const restriction: VendorRestrictionRecord = {
      restrictionId: randomUUID(),
      reason: body.reason,
      restrictedFunctions: [...new Set(body.restrictedFunctions)],
      requiredActions: body.requiredActions,
      imposedAt,
      imposedBy: adminId,
    };
    await this.save(vendor, { ...vendor, restriction, updatedAt: imposedAt }, [
      this.history(vendor.vendorId, 'restrictionSet', adminId, imposedAt, { restriction }),
    ]);
    this.logger.info({ event: 'vendor_restriction_set', vendorId: vendor.vendorId, restrictionId: restriction.restrictionId });
    return { vendorId: vendor.vendorId, status: vendor.status, restriction: toRestrictionView(restriction) };
  }

  /** DELETE /vendors/{vendorId}/restriction. Lifting a restriction that is not there is a no-op. */
  async liftRestriction(request: LambdaRequest) {
    const adminId = assertAdminAccess(request);
    const vendor = await this.requireVendor(request);
    const lifted = { vendorId: vendor.vendorId, status: vendor.status, restriction: null };
    if (!vendor.restriction) return lifted;
    const at = this.now().toISOString();
    const next: VendorDdbItem = { ...vendor, updatedAt: at };
    delete next.restriction;
    await this.save(vendor, next, [
      this.history(vendor.vendorId, 'restrictionLifted', adminId, at, { restriction: vendor.restriction }),
    ]);
    this.logger.info({ event: 'vendor_restriction_lifted', vendorId: vendor.vendorId, restrictionId: vendor.restriction.restrictionId });
    return lifted;
  }

  private async requireVendor(request: LambdaRequest): Promise<VendorDdbItem> {
    const vendor = await this.vendors.getVendorById(getVendorId(request));
    if (!vendor) throw new NotFoundError('Vendor not found');
    return vendor;
  }

  private history(
    vendorId: string,
    action: VendorReviewHistoryDdbItem['action'],
    actorId: string,
    at: string,
    detail: Pick<VendorReviewHistoryDdbItem, 'changeRequest' | 'restriction'>,
  ) {
    const item: VendorReviewHistoryDdbItem = {
      PK: VendorKeyBuilder.vendorPk(vendorId),
      SK: VendorKeyBuilder.reviewHistorySk(at, randomUUID()),
      vendorId,
      action,
      actorId,
      at,
      ...detail,
      entityType: VENDOR_REVIEW_HISTORY_ENTITY_TYPE,
    };
    return { item: { ...item }, condition: 'not_exists' as const };
  }

  private async save(
    current: VendorDdbItem,
    next: VendorDdbItem,
    puts: Array<{ item: Record<string, unknown>; condition: 'exists' | 'not_exists' }>,
  ): Promise<void> {
    try {
      await this.vendors.transactVendorProfile({
        profile: next,
        expectedUpdatedAt: current.updatedAt,
        expectedStatus: current.status,
        puts,
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        throw new ConflictError('The vendor changed meanwhile; reload and try again');
      }
      throw error;
    }
  }
}

let service: VendorReviewService;
export function getVendorReviewService(): VendorReviewService {
  if (!service) service = new VendorReviewService();
  return service;
}
