import { createHash } from 'crypto';

import {
  VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE,
  VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE,
  VENDOR_COMMITMENT_EVENT_VERSION,
  VENDOR_COMMITMENT_UPDATED_EVENT_TYPE,
  vendorCommitmentIdempotencyKey,
  type VendorCommitmentEventPayload,
  type VendorCommitmentEventType,
  type VendorCommitmentSupply,
} from '@api-hub/event-platform';

import {
  CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE,
  CAPACITY_COMMITMENT_REVISION_ENTITY_TYPE,
  CAPACITY_POOL_MEMBER_ENTITY_TYPE,
  VendorKeyBuilder,
} from '../utils/constants/vendor-key-builder';
import {
  CAPACITY_COMMITMENT_STATUS,
  CapacityCommitmentDdbItem,
  CapacityCommitmentStatus,
  packageScopeOfferingId,
} from './capacity-commitment';
import {
  COMMITMENT_SCHEMA_VERSION,
  CapacityChangeKind,
  CommittedCapacitySummary,
  CrewCapacityTerms,
} from './crew-capacity';

/** Crew-minute commitment with the v2 attributes guaranteed present. */
export type CrewMinuteCommitment = CapacityCommitmentDdbItem & {
  schemaVersion: 2;
  commitmentVersion: number;
  capacityPoolId: string;
  capacityTerms: CrewCapacityTerms & { crewIds: string[] };
  capacitySummary: CommittedCapacitySummary;
  salesBlocked?: boolean;
};

export function isCrewMinuteCommitment(
  item: Pick<CapacityCommitmentDdbItem, 'schemaVersion' | 'capacityTerms'> | null | undefined,
): item is CrewMinuteCommitment {
  return item?.schemaVersion === COMMITMENT_SCHEMA_VERSION.CREW_MINUTES && Boolean(item.capacityTerms);
}

/** Commitment served by the members of one team through a team coverage. */
export type WorkforceCommitment = CrewMinuteCommitment & {
  capacityTerms: CrewMinuteCommitment['capacityTerms'] & {
    workforce: NonNullable<CrewCapacityTerms['workforce']>;
  };
};

export function isWorkforceCommitment(
  item: Pick<CapacityCommitmentDdbItem, 'schemaVersion' | 'capacityTerms'> | null | undefined,
): item is WorkforceCommitment {
  return isCrewMinuteCommitment(item) && Boolean(item.capacityTerms.workforce);
}

export function commitmentSchemaVersion(item: Pick<CapacityCommitmentDdbItem, 'schemaVersion'>): number {
  return item.schemaVersion ?? COMMITMENT_SCHEMA_VERSION.LEGACY_SLOT_UNITS;
}

/**
 * Immutable record of one supply version. Written in the same transaction as the
 * commitment change; `attribute_not_exists` makes a version impossible to overwrite.
 */
export interface CapacityCommitmentRevisionDdbItem {
  PK: string;
  SK: string;
  entityType: typeof CAPACITY_COMMITMENT_REVISION_ENTITY_TYPE;
  commitmentId: string;
  commitmentVersion: number;
  vendorId: string;
  supply: VendorCommitmentSupply;
  previousCommitmentVersion: number | null;
  changeKinds: CapacityChangeKind[];
  changeRequestId?: string;
  recordedBy: string;
  recordedAt: string;
}

export const OUTBOX_STATUS = {
  PENDING: 'pending',
  PUBLISHED: 'published',
} as const;

export type OutboxStatus = (typeof OUTBOX_STATUS)[keyof typeof OUTBOX_STATUS];

/**
 * Transactional outbox row. The stream consumer publishes it and marks it published;
 * while pending it carries GSI1 keys so the recovery sweep can find it without a scan.
 */
export interface CapacityCommitmentOutboxDdbItem {
  PK: string;
  SK: string;
  entityType: typeof CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE;
  eventId: string;
  eventType: VendorCommitmentEventType;
  eventVersion: string;
  idempotencyKey: string;
  correlationId: string;
  vendorId: string;
  commitmentId: string;
  commitmentVersion: number;
  payload: VendorCommitmentEventPayload;
  status: OutboxStatus;
  publishAttempts: number;
  createdAt: string;
  publishedAt?: string;
  lastError?: string;
  GSI1PK?: string;
  GSI1SK?: string;
}

export interface CapacityPoolMemberDdbItem {
  PK: string;
  SK: string;
  entityType: typeof CAPACITY_POOL_MEMBER_ENTITY_TYPE;
  capacityPoolId: string;
  commitmentId: string;
  vendorId: string;
  communityId: string;
  createdAt: string;
}

/** Deterministic: the same commitment version always yields the same event id. */
export function commitmentEventId(commitmentId: string, commitmentVersion: number): string {
  const digest = createHash('sha256')
    .update(`commitmentEvent|${commitmentId}|${commitmentVersion}`)
    .digest('hex');
  return `evt_${digest.slice(0, 32)}`;
}

/** The Phase 2 supply contract for one commitment version. */
export function toCommitmentSupply(item: CrewMinuteCommitment): VendorCommitmentSupply {
  const terms = item.capacityTerms;
  return {
    commitmentId: item.commitmentId,
    commitmentVersion: item.commitmentVersion,
    schemaVersion: COMMITMENT_SCHEMA_VERSION.CREW_MINUTES,
    vendorId: item.vendorId,
    communityId: item.communityId,
    proposalId: item.proposalId,
    capacityPoolId: item.capacityPoolId,
    status: item.status,
    salesBlocked: item.salesBlocked === true,
    capacityUnit: terms.capacityUnit,
    timezone: terms.timezone,
    effectiveFrom: item.window.startDate,
    effectiveTo: item.window.endDate,
    crewIds: terms.crewIds,
    workingDays: terms.workingDays,
    workingIntervals: terms.workingIntervals,
    breakIntervals: terms.breakIntervals,
    crewSchedules: terms.crewSchedules ?? [],
    exceptions: terms.exceptions ?? [],
    primaryOfferingId: packageScopeOfferingId(item.scope) ?? terms.supportedOfferingIds[0],
    supportedOfferingIds: terms.supportedOfferingIds,
    operationalBufferPercent: terms.operationalBufferPercent,
    capacitySummary: item.capacitySummary as VendorCommitmentSupply['capacitySummary'],
    legacy: {
      quantity: item.quantity,
      dailyWindow: item.window.dailyWindow,
      daysOfWeek: item.window.daysOfWeek ?? [],
    },
    ...(terms.workforce ? { workforce: terms.workforce } : {}),
  };
}

export function eventTypeForStatus(
  status: CapacityCommitmentStatus,
  previousCommitmentVersion: number | null,
): VendorCommitmentEventType {
  if (status === CAPACITY_COMMITMENT_STATUS.CANCELLED) return VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE;
  return previousCommitmentVersion === null
    ? VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE
    : VENDOR_COMMITMENT_UPDATED_EVENT_TYPE;
}

export interface SupplyRecordInput {
  commitment: CrewMinuteCommitment;
  previousCommitmentVersion: number | null;
  changeKinds: CapacityChangeKind[];
  changeRequestId?: string;
  actorId: string;
  at: string;
  correlationId: string;
}

/** Revision + outbox rows for one commitment version. Both are written in the caller's transaction. */
export function buildSupplyRecords(input: SupplyRecordInput): {
  revision: CapacityCommitmentRevisionDdbItem;
  outbox: CapacityCommitmentOutboxDdbItem;
} {
  const { commitment } = input;
  const supply = toCommitmentSupply(commitment);
  const eventId = commitmentEventId(commitment.commitmentId, commitment.commitmentVersion);
  const payload: VendorCommitmentEventPayload = {
    ...supply,
    previousCommitmentVersion: input.previousCommitmentVersion,
    changeKinds: input.changeKinds,
    ...(input.changeRequestId ? { changeRequestId: input.changeRequestId } : {}),
    actorId: input.actorId,
    occurredAt: input.at,
  };
  return {
    revision: {
      PK: VendorKeyBuilder.vendorPk(commitment.vendorId),
      SK: VendorKeyBuilder.capacityCommitmentRevisionSk(commitment.commitmentId, commitment.commitmentVersion),
      entityType: CAPACITY_COMMITMENT_REVISION_ENTITY_TYPE,
      commitmentId: commitment.commitmentId,
      commitmentVersion: commitment.commitmentVersion,
      vendorId: commitment.vendorId,
      supply,
      previousCommitmentVersion: input.previousCommitmentVersion,
      changeKinds: input.changeKinds,
      ...(input.changeRequestId ? { changeRequestId: input.changeRequestId } : {}),
      recordedBy: input.actorId,
      recordedAt: input.at,
    },
    outbox: {
      PK: VendorKeyBuilder.vendorPk(commitment.vendorId),
      SK: VendorKeyBuilder.capacityCommitmentOutboxSk(commitment.commitmentId, commitment.commitmentVersion),
      entityType: CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE,
      eventId,
      eventType: eventTypeForStatus(commitment.status, input.previousCommitmentVersion),
      eventVersion: VENDOR_COMMITMENT_EVENT_VERSION,
      idempotencyKey: vendorCommitmentIdempotencyKey(commitment.commitmentId, commitment.commitmentVersion),
      correlationId: input.correlationId,
      vendorId: commitment.vendorId,
      commitmentId: commitment.commitmentId,
      commitmentVersion: commitment.commitmentVersion,
      payload,
      status: OUTBOX_STATUS.PENDING,
      publishAttempts: 0,
      createdAt: input.at,
      GSI1PK: VendorKeyBuilder.capacityEventPendingGsi1Pk(),
      GSI1SK: VendorKeyBuilder.capacityEventPendingGsi1Sk(input.at, eventId),
    },
  };
}

export function buildPoolMember(commitment: CrewMinuteCommitment): CapacityPoolMemberDdbItem {
  return {
    PK: VendorKeyBuilder.capacityPoolPk(commitment.capacityPoolId),
    SK: VendorKeyBuilder.capacityPoolMemberSk(commitment.commitmentId),
    entityType: CAPACITY_POOL_MEMBER_ENTITY_TYPE,
    capacityPoolId: commitment.capacityPoolId,
    commitmentId: commitment.commitmentId,
    vendorId: commitment.vendorId,
    communityId: commitment.communityId,
    createdAt: commitment.createdAt,
  };
}
