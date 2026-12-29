import { completionPhotos } from '../domain/visit-completion';
import { VisitCompletionEvidence } from '../types/package-visit.types';
import { EvidenceStorage, storageNotConfigured } from './evidence-storage';

/** One wash photo with a short-lived link. The object key and bucket never leave the service. */
export interface SignedEvidencePhoto {
  photoId: string;
  angle: string;
  phase: string;
  url: string;
  urlExpiresAt: string;
  caption?: string;
  capturedAt: string;
}

/** Signs a read link for every photo of a completion. PDFs are evidence but not photos. */
export async function signEvidencePhotos(
  evidence: VisitCompletionEvidence,
  storage: () => EvidenceStorage,
): Promise<SignedEvidencePhoto[]> {
  const photos = completionPhotos(evidence);
  if (photos.length === 0) return [];
  const store = storage();
  if (!store.isConfigured()) throw storageNotConfigured();
  return Promise.all(photos.map(async (photo) => {
    const signed = await store.createReadUrl({ objectKey: photo.objectKey });
    return {
      photoId: photo.objectKey.slice(photo.objectKey.lastIndexOf('/') + 1),
      angle: photo.angle,
      phase: photo.phase,
      url: signed.url,
      urlExpiresAt: signed.expiresAt,
      ...(photo.caption ? { caption: photo.caption } : {}),
      capturedAt: photo.capturedAt,
    };
  }));
}
