import { CAPACITY_HOLDING_STATUSES, CapacityCommitmentDdbItem } from './capacity-commitment';
import { commitmentSchemaVersion } from './commitment-supply';
import { COMMITMENT_SCHEMA_VERSION } from './crew-capacity';

export const MIGRATION_CLASSIFICATION = {
  CREW_MINUTE: 'crewMinute',
  REQUIRES_OPERATIONAL_REVIEW: 'requiresOperationalReview',
  INACTIVE: 'inactive',
} as const;
export type MigrationClassification =
  (typeof MIGRATION_CLASSIFICATION)[keyof typeof MIGRATION_CLASSIFICATION];

export const MIGRATION_REVIEW_REASON = {
  /** Slot quantity has no defensible crew-minute equivalent (no ×30, no ×duration). */
  LEGACY_QUANTITY_NOT_CONVERTIBLE: 'legacyQuantityNotConvertible',
  NO_CREWS_ASSIGNED: 'noCrewsAssigned',
  NO_TIMEZONE: 'noTimezone',
  HAS_SOLD_OBLIGATIONS: 'hasSoldObligations',
  MISSING_OFFERING_ID: 'missingOfferingId',
  EVERY_DAY_IMPLICIT: 'everyDayImplicit',
} as const;
export type MigrationReviewReason =
  (typeof MIGRATION_REVIEW_REASON)[keyof typeof MIGRATION_REVIEW_REASON];

export interface CommitmentMigrationRow {
  commitmentId: string;
  vendorId: string;
  communityId: string;
  status: CapacityCommitmentDdbItem['status'];
  schemaVersion: number;
  classification: MigrationClassification;
  reasons: MigrationReviewReason[];
  legacy: {
    quantity: number;
    startDate: string;
    endDate: string;
    dailyWindow: CapacityCommitmentDdbItem['window']['dailyWindow'];
    daysOfWeek: CapacityCommitmentDdbItem['window']['daysOfWeek'] | null;
    /** Length of the legacy daily window. Informational only; not crew minutes. */
    dailyWindowMinutes: number | null;
    offeringId: string | null;
    reservedSoldQuantity: number;
    claimedPeriodQuantity: number;
  };
}

export interface CrewMinuteMigrationReport {
  dryRun: true;
  generatedAt: string;
  totals: Record<MigrationClassification, number> & { commitments: number };
  rows: CommitmentMigrationRow[];
}

function windowMinutes(window: CapacityCommitmentDdbItem['window']): number | null {
  const { startTime, endTime } = window.dailyWindow ?? {};
  if (!startTime || !endTime) return null;
  const [sh, sm] = startTime.split(':').map(Number);
  const [eh, em] = endTime.split(':').map(Number);
  const minutes = eh * 60 + em - (sh * 60 + sm);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

/**
 * Non-destructive classification of existing commitments. Legacy rows are never
 * converted: they are flagged for operations to re-issue as crew-minute proposals.
 */
export function classifyCommitmentForMigration(item: CapacityCommitmentDdbItem): CommitmentMigrationRow {
  const schemaVersion = commitmentSchemaVersion(item);
  const reservedSoldQuantity = item.reservedSoldQuantity ?? 0;
  const claimedPeriodQuantity = item.claimedPeriodQuantity ?? 0;
  const reasons: MigrationReviewReason[] = [];
  let classification: MigrationClassification;

  if (schemaVersion === COMMITMENT_SCHEMA_VERSION.CREW_MINUTES) {
    classification = MIGRATION_CLASSIFICATION.CREW_MINUTE;
  } else if (!CAPACITY_HOLDING_STATUSES.includes(item.status)) {
    classification = MIGRATION_CLASSIFICATION.INACTIVE;
  } else {
    classification = MIGRATION_CLASSIFICATION.REQUIRES_OPERATIONAL_REVIEW;
    reasons.push(
      MIGRATION_REVIEW_REASON.LEGACY_QUANTITY_NOT_CONVERTIBLE,
      MIGRATION_REVIEW_REASON.NO_CREWS_ASSIGNED,
      MIGRATION_REVIEW_REASON.NO_TIMEZONE,
    );
    if (reservedSoldQuantity > 0 || claimedPeriodQuantity > 0) {
      reasons.push(MIGRATION_REVIEW_REASON.HAS_SOLD_OBLIGATIONS);
    }
    if (!item.scope?.offeringId) reasons.push(MIGRATION_REVIEW_REASON.MISSING_OFFERING_ID);
    if (!item.window?.daysOfWeek?.length) reasons.push(MIGRATION_REVIEW_REASON.EVERY_DAY_IMPLICIT);
  }

  return {
    commitmentId: item.commitmentId,
    vendorId: item.vendorId,
    communityId: item.communityId,
    status: item.status,
    schemaVersion,
    classification,
    reasons,
    legacy: {
      quantity: item.quantity,
      startDate: item.window.startDate,
      endDate: item.window.endDate,
      dailyWindow: item.window.dailyWindow,
      daysOfWeek: item.window.daysOfWeek ?? null,
      dailyWindowMinutes: windowMinutes(item.window),
      offeringId: item.scope?.offeringId ?? null,
      reservedSoldQuantity,
      claimedPeriodQuantity,
    },
  };
}

export function buildCrewMinuteMigrationReport(
  items: readonly CapacityCommitmentDdbItem[],
  now: Date = new Date(),
): CrewMinuteMigrationReport {
  const rows = items.map(classifyCommitmentForMigration);
  const totals = {
    commitments: rows.length,
    [MIGRATION_CLASSIFICATION.CREW_MINUTE]: 0,
    [MIGRATION_CLASSIFICATION.REQUIRES_OPERATIONAL_REVIEW]: 0,
    [MIGRATION_CLASSIFICATION.INACTIVE]: 0,
  };
  for (const row of rows) totals[row.classification] += 1;
  return { dryRun: true, generatedAt: now.toISOString(), totals, rows };
}
