import type { DocumentType } from '../types/api-types';
import type {
  VendorBankDdbItem,
  VendorChangeIssueRecord,
  VendorDdbItem,
  VendorDocumentDdbItem,
} from '../types/repository.types';
import { DOCUMENT_STATUS, ONBOARDING_SECTION, ONBOARDING_STATUS, OnboardingSection } from './onboarding';

/** Whether the vendor has touched the item since Carish asked for the correction. */
export const CHANGE_ISSUE_STATUS = { OPEN: 'open', UPDATED: 'updated' } as const;
export type ChangeIssueStatus = (typeof CHANGE_ISSUE_STATUS)[keyof typeof CHANGE_ISSUE_STATUS];

export interface VendorChangeRequestView {
  requestedAt: string;
  note?: string;
  issues: Array<{
    issueId: string;
    section: OnboardingSection;
    documentId?: string;
    documentType?: DocumentType;
    message: string;
    status: ChangeIssueStatus;
  }>;
}

const REVIEWABLE = new Set<string>([ONBOARDING_STATUS.PENDING_REVIEW, ONBOARDING_STATUS.COMPLETED]);

/** Corrections can be asked for only while a submitted application waits for a decision. */
export function canRequestChanges(vendor: Pick<VendorDdbItem, 'status' | 'onboardingStatus'>): boolean {
  return vendor.status === 'PENDING_VERIFICATION' && REVIEWABLE.has(vendor.onboardingStatus);
}

/** Only a document whose upload was confirmed can be reviewed. */
export function isReviewableDocument(document: Pick<VendorDocumentDdbItem, 'status'>): boolean {
  return document.status === DOCUMENT_STATUS.UPLOADED || document.status === DOCUMENT_STATUS.VERIFIED;
}

/** Records that these sections were saved after the correction was asked for. */
export function markSectionsUpdated(
  profile: VendorDdbItem,
  sections: readonly string[],
  updatedAt: string,
): VendorDdbItem {
  if (profile.onboardingStatus !== ONBOARDING_STATUS.CHANGES_REQUESTED || !profile.changeRequest) return profile;
  return {
    ...profile,
    changeRequest: {
      ...profile.changeRequest,
      issues: profile.changeRequest.issues.map((issue) =>
        !issue.documentId && sections.includes(issue.section) ? { ...issue, updatedAt } : issue),
    },
  };
}

export function withoutChangeRequest(profile: VendorDdbItem): VendorDdbItem {
  const next = { ...profile };
  delete next.changeRequest;
  return next;
}

/** Vendor-facing corrections. Undefined once the application is submitted again. Never names the reviewer. */
export function toChangeRequestView(
  profile: VendorDdbItem,
  saved: { documents: readonly VendorDocumentDdbItem[]; bank?: VendorBankDdbItem },
): VendorChangeRequestView | undefined {
  const request = profile.changeRequest;
  if (!request || profile.onboardingStatus !== ONBOARDING_STATUS.CHANGES_REQUESTED) return undefined;
  return {
    requestedAt: request.requestedAt,
    ...(request.note ? { note: request.note } : {}),
    issues: request.issues.map((issue) => ({
      issueId: issue.issueId,
      section: issue.section,
      ...(issue.documentId ? { documentId: issue.documentId } : {}),
      ...(issue.documentType ? { documentType: issue.documentType } : {}),
      message: issue.message,
      status: isUpdated(issue, request.requestedAt, saved)
        ? CHANGE_ISSUE_STATUS.UPDATED
        : CHANGE_ISSUE_STATUS.OPEN,
    })),
  };
}

function isUpdated(
  issue: VendorChangeIssueRecord,
  requestedAt: string,
  saved: { documents: readonly VendorDocumentDdbItem[]; bank?: VendorBankDdbItem },
): boolean {
  if (issue.documentId) {
    // A deleted document is replaced under a new id, so match by type as well.
    return saved.documents.some((document) =>
      (document.documentId === issue.documentId || document.documentType === issue.documentType)
      && document.status === DOCUMENT_STATUS.UPLOADED);
  }
  if (issue.updatedAt) return true;
  return issue.section === ONBOARDING_SECTION.BANK_DETAILS
    && Boolean(saved.bank && saved.bank.updatedAt > requestedAt);
}
