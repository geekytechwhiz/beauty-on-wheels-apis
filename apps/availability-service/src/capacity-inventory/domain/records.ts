import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import type {
  AdjustmentKind,
  CommitmentProcessingStatus,
  ConflictKind,
  ConflictStatus,
  ContributorStatus,
  GenerationStatus,
  InventoryMode,
  ObligationCoverage,
  SnapshotSource,
} from './constants';

/** Authoritative pool control record (`CAPACITY_POOL#{id}` / `META`). */
export interface CapacityPool {
  capacityPoolId: string;
  vendorId: string;
  communityId: string;
  timezone: string;
  crewIds: string[];
  inventoryMode: InventoryMode;
  obligationCoverage: ObligationCoverage;
  /** Set when at least one commitment supplies individual members instead of a crew unit. */
  workforceBased?: boolean;
  /** Local HH:mm cut points fixed at pool creation so block ids stay stable. */
  blockBoundaries: string[];
  desiredInventoryRevision: number;
  /** 0 until the first revision is published. */
  activeInventoryRevision: number;
  generationStatus?: GenerationStatus;
  coverageFrom?: string;
  coverageThrough?: string;
  lastPublishedAt?: string;
  /** UTC instant of the pool's next local midnight, when the horizon should roll forward. */
  nextHorizonCheckAt?: string;
  /**
   * Active supply-change fence. While set and unexpired, new holds on this pool are
   * refused (checked inside every hold transaction); confirm/release are unaffected.
   */
  supplyFenceId?: string;
  supplyFenceExpiresAt?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CapacityPoolContributor {
  capacityPoolId: string;
  commitmentId: string;
  status: ContributorStatus;
  desiredVersion: number;
  appliedVersion: number;
  salesBlocked: boolean;
  effectiveFrom: string;
  effectiveTo: string;
  requestedRevision: number;
  version: number;
  updatedAt: string;
}

export interface CapacityCommitmentState {
  commitmentId: string;
  capacityPoolId: string;
  vendorId: string;
  communityId: string;
  /** Highest version seen on any channel, including ones not applied. */
  observedVersion: number;
  desiredVersion: number;
  appliedVersion: number;
  /** Set once a cancelled version is accepted; later versions cannot reopen supply. */
  cancelledAtVersion?: number;
  processingStatus: CommitmentProcessingStatus;
  lastEventId?: string;
  version: number;
  updatedAt: string;
}

export interface CapacitySupplySnapshot {
  commitmentId: string;
  commitmentVersion: number;
  checksum: string;
  supply: VendorCommitmentSupply;
  source: SnapshotSource;
  eventId?: string;
  eventType?: string;
  previousCommitmentVersion?: number | null;
  correlationId?: string;
  receivedAt: string;
}

export interface CapacityGenerationJob {
  capacityPoolId: string;
  revision: number;
  status: GenerationStatus;
  reason: string;
  /** Commitment versions this revision must reflect at minimum. */
  sourceVersions: Record<string, number>;
  rangeFrom?: string;
  rangeTo?: string;
  attempts: number;
  leaseToken?: string;
  leaseExpiresAt?: string;
  nextAttemptAt: string;
  bucketsWritten: number;
  /** `date#memberId` of declared absences, fixed when the job starts so a resumed job plans the same supply. */
  unavailableStaff?: string[];
  lastError?: string;
  validationIssues?: string[];
  correlationId?: string;
  startedAt?: string;
  completedAt?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CapacityGenerationChunk {
  capacityPoolId: string;
  revision: number;
  month: string;
  bucketsWritten: number;
  completedAt: string;
}

/** Visits sold (held, paid or renewal-reserved) against one commitment on one date. */
export interface CommercialUsage {
  capacityPoolId: string;
  date: string;
  commitmentId: string;
  usedVisits: number;
  updatedAt: string;
}

export interface CapacityAdjustment {
  capacityPoolId: string;
  date: string;
  crewId: string;
  blockId: string;
  revision: number;
  kind: AdjustmentKind;
  previousSellableMinutes: number;
  sellableMinutes: number;
  heldMinutes: number;
  soldMinutes: number;
  deficitMinutes: number;
  commitmentId: string;
  commitmentVersion: number;
  recordedAt: string;
}

export interface CapacityConflict {
  conflictId: string;
  capacityPoolId: string;
  kind: ConflictKind;
  status: ConflictStatus;
  date?: string;
  crewId?: string;
  blockId?: string;
  commitmentId?: string;
  commitmentVersion?: number;
  details: Record<string, string | number | boolean>;
  occurrences: number;
  detectedAt: string;
  lastSeenAt: string;
  resolvedAt?: string;
  version: number;
}
