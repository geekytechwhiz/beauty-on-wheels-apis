/** Manager operations that move a V2 visit's sold capacity. */
export const VISIT_TRANSFER_KIND = {
  REASSIGN: 'reassign',
  RESCHEDULE: 'reschedule',
} as const;
export type VisitTransferKind = (typeof VISIT_TRANSFER_KIND)[keyof typeof VISIT_TRANSFER_KIND];

/**
 * fenced: visit is locked and the Availability transfer has not been confirmed yet.
 * replacementConfirmed: Availability moved the allocation; the visit update is still pending.
 * completed / failed: terminal. failed means Availability refused and nothing moved.
 * reconciliationRequired: retries are exhausted; the visit stays fenced for an operator.
 */
export const VISIT_TRANSFER_STATUS = {
  FENCED: 'fenced',
  REPLACEMENT_CONFIRMED: 'replacementConfirmed',
  COMPLETED: 'completed',
  FAILED: 'failed',
  RECONCILIATION_REQUIRED: 'reconciliationRequired',
} as const;
export type VisitTransferStatus = (typeof VISIT_TRANSFER_STATUS)[keyof typeof VISIT_TRANSFER_STATUS];

export const TERMINAL_VISIT_TRANSFER_STATUSES: readonly VisitTransferStatus[] = [
  VISIT_TRANSFER_STATUS.COMPLETED,
  VISIT_TRANSFER_STATUS.FAILED,
];

export interface VisitTransferBucket {
  capacityPoolId: string;
  date: string;
  crewId: string;
  blockId: string;
}

export interface VisitTransferOperation {
  operationId: string;
  vendorId: string;
  visitId: string;
  planId: string;
  kind: VisitTransferKind;
  requestHash: string;
  actorId: string;
  reservationId: string;
  ordinal: number;
  /** Crew whose capacity will hold the visit after the move. */
  targetCrewId: string;
  targetDate: string;
  /** Crew the visit is assigned to afterwards; absent keeps the visit unassigned. */
  assignCrewId?: string;
  assignStaffIds?: string[];
  source: { allocatedCrewId?: string; assignedCrewId?: string; date: string };
  status: VisitTransferStatus;
  attempts: number;
  nextAttemptAt?: string;
  failureCode?: string;
  failureMessage?: string;
  fromBucket?: VisitTransferBucket;
  toBucket?: VisitTransferBucket;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  version: number;
}
