import { BookingError } from '../errors';
import {
  PACKAGE_VISIT_STATUS,
  PackageVisitRecord,
  VISIT_VALIDATION_STATUS,
  VisitCompletionEvidence,
} from '../types/package-visit.types';

export interface CompletionSubmission {
  checklist: Array<{ itemId: string; label: string; done: true }>;
  evidenceObjectKeys?: string[];
  photos?: Array<{
    objectKey: string;
    angle: 'FRONT' | 'REAR' | 'DASHBOARD' | 'WHEELS';
    phase: 'BEFORE' | 'AFTER';
    caption?: string;
  }>;
}

export interface CompletionActor {
  staffId: string;
  userId?: string;
}

/** Object-key prefix a visit's evidence must live under. Prevents citing another visit's files. */
export function evidencePrefix(vendorId: string, visitId: string): string {
  return `visit-evidence/${vendorId}/${visitId}/`;
}

type EvidencePhoto = NonNullable<VisitCompletionEvidence['photos']>[number];
type EvidenceShot = Pick<EvidencePhoto, 'angle'> & { phase: EvidencePhoto['phase'] | 'MISSED' };

const SHOT_KEY = /^(BEFORE|AFTER)-(FRONT|REAR|DASHBOARD|WHEELS)-/;

/** Name of an uploaded photo. It carries the shot, so a completion that sends only object keys keeps it. */
export function evidenceFileName(shot: EvidenceShot, id: string, extension: string): string {
  return `${shot.phase}-${shot.angle}-${id}.${extension}`;
}

/**
 * Photos to show for a completion. Callers that submit `evidenceObjectKeys` store no photo
 * metadata, so it is read from the key. Keys issued before names carried the shot are shown as
 * the post-wash front photo. PDFs are evidence but not photos.
 */
export function completionPhotos(evidence: VisitCompletionEvidence): EvidencePhoto[] {
  if (evidence.photos?.length) return evidence.photos;
  return evidence.evidenceKeys.filter((key) => !key.endsWith('.pdf')).map((objectKey) => {
    const shot = SHOT_KEY.exec(objectKey.slice(objectKey.lastIndexOf('/') + 1));
    return {
      objectKey,
      angle: (shot?.[2] as EvidencePhoto['angle'] | undefined) ?? 'FRONT',
      phase: (shot?.[1] as EvidencePhoto['phase'] | undefined) ?? 'AFTER',
      capturedAt: evidence.submittedAt,
    };
  });
}

export function assertEvidenceKeysBelongToVisit(
  keys: readonly string[],
  vendorId: string,
  visitId: string,
): void {
  const prefix = evidencePrefix(vendorId, visitId);
  for (const key of keys) {
    const name = key.startsWith(prefix) ? key.slice(prefix.length) : '';
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      throw new BookingError(
        'INVALID_EVIDENCE_KEY',
        'evidenceObjectKeys must be keys issued by the evidence upload-url route for this visit',
        400,
        'evidenceObjectKeys',
        false,
      );
    }
  }
  if (new Set(keys).size !== keys.length) {
    throw new BookingError('INVALID_EVIDENCE_KEY', 'evidenceObjectKeys must be unique', 400, 'evidenceObjectKeys', false);
  }
}

export function buildCompletionEvidence(
  input: CompletionSubmission,
  actor: CompletionActor,
  nowIso: string,
): VisitCompletionEvidence {
  return {
    checklist: input.checklist.map((item) => ({ itemId: item.itemId, label: item.label, done: true as const })),
    evidenceKeys: [...(input.evidenceObjectKeys ?? input.photos?.map((photo) => photo.objectKey) ?? [])],
    ...(input.photos ? {
      photos: input.photos.map((photo) => ({ ...photo, capturedAt: nowIso })),
    } : {}),
    submittedAt: nowIso,
    submittedBy: { staffId: actor.staffId, ...(actor.userId ? { userId: actor.userId } : {}) },
  };
}

/** True when a replayed complete carries exactly the evidence already stored. */
export function sameSubmission(
  stored: VisitCompletionEvidence | undefined,
  input: CompletionSubmission,
): boolean {
  if (!stored) return false;
  const sortedItems = (items: Array<{ itemId: string; label: string }>) => JSON.stringify(
    [...items].map((item) => [item.itemId, item.label]).sort((a, b) => a[0].localeCompare(b[0])),
  );
  const keys = [...(input.evidenceObjectKeys ?? input.photos?.map((photo) => photo.objectKey) ?? [])].sort();
  const storedKeys = [...stored.evidenceKeys].sort();
  return sortedItems(stored.checklist) === sortedItems(input.checklist)
    && JSON.stringify(keys) === JSON.stringify(storedKeys);
}

/**
 * Replay of a completed visit. Identical evidence is an idempotent success.
 * Different evidence is refused so a vendor cannot rewrite what an admin may be
 * reviewing (or has approved).
 */
export function assertReplayMatches(visit: PackageVisitRecord, input: CompletionSubmission): void {
  // Visits completed before evidence was required keep their old idempotent replay.
  if (!visit.completionEvidence) return;
  if (sameSubmission(visit.completionEvidence, input)) return;
  if (visit.validationStatus === VISIT_VALIDATION_STATUS.APPROVED) {
    throw new BookingError(
      'EVIDENCE_LOCKED',
      'Completion evidence cannot be changed after the visit was approved',
      409,
      'evidenceObjectKeys',
      false,
    );
  }
  throw new BookingError(
    'VISIT_ALREADY_COMPLETED',
    'Visit is already completed; evidence cannot be resubmitted',
    409,
    'visitId',
    false,
  );
}

export function assertEvidenceMutable(visit: PackageVisitRecord): void {
  if (visit.validationStatus === VISIT_VALIDATION_STATUS.APPROVED) {
    throw new BookingError(
      'EVIDENCE_LOCKED',
      'Completion evidence cannot be changed after the visit was approved',
      409,
      'visitId',
      false,
    );
  }
}

export function applyCompletionReview(
  visit: PackageVisitRecord,
  review: { decision: 'APPROVED' | 'REJECTED'; note?: string },
  reviewerId: string,
  nowIso: string,
): { visit: PackageVisitRecord; idempotent: boolean } {
  if (visit.status !== PACKAGE_VISIT_STATUS.COMPLETED || !visit.completionEvidence) {
    throw new BookingError(
      'VISIT_NOT_REVIEWABLE',
      'Only completed visits with submitted evidence can be reviewed',
      409,
      'visitId',
      false,
    );
  }
  if (visit.validationStatus === review.decision) return { visit, idempotent: true };
  if (visit.validationStatus !== VISIT_VALIDATION_STATUS.PENDING_REVIEW) {
    throw new BookingError(
      'REVIEW_ALREADY_DECIDED',
      `Completion review is already ${visit.validationStatus ?? 'decided'}`,
      409,
      'decision',
      false,
    );
  }
  const approved = review.decision === VISIT_VALIDATION_STATUS.APPROVED;
  return {
    idempotent: false,
    visit: {
      ...visit,
      validationStatus: review.decision,
      payoutEligible: approved,
      reviewedAt: nowIso,
      reviewedBy: reviewerId,
      ...(review.note ? { reviewNote: review.note } : {}),
      updatedAt: nowIso,
      version: visit.version + 1,
    },
  };
}
