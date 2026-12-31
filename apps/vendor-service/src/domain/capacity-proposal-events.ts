import { createHash } from 'crypto';

import {
  CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE,
  CAPACITY_PROPOSAL_EVENT_VERSION,
  CAPACITY_PROPOSAL_SENT_EVENT_TYPE,
  type CapacityProposalClosedPayload,
  type CapacityProposalSentPayload,
} from '@api-hub/event-platform';

import { CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE, VendorKeyBuilder } from '../utils/constants/vendor-key-builder';
import {
  CAPACITY_PROPOSAL_STATUS,
  type CapacityProposalDdbItem,
  type CapacityProposalStatus,
} from './capacity-proposal';
import { OUTBOX_STATUS, type CapacityCommitmentOutboxDdbItem } from './commitment-supply';

/** Shares the capacity outbox, its stream consumer and its replay sweep. */
export type CapacityProposalOutboxDdbItem = Omit<
  CapacityCommitmentOutboxDdbItem,
  'eventType' | 'payload' | 'commitmentId' | 'commitmentVersion'
> & {
  proposalId: string;
  commitmentId?: undefined;
  commitmentVersion?: undefined;
} & (
    | { eventType: typeof CAPACITY_PROPOSAL_SENT_EVENT_TYPE; payload: CapacityProposalSentPayload }
    | { eventType: typeof CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE; payload: CapacityProposalClosedPayload }
  );

export type CapacityOutboxDdbItem = CapacityCommitmentOutboxDdbItem | CapacityProposalOutboxDdbItem;

const CLOSED_OUTCOME: Partial<Record<CapacityProposalStatus, CapacityProposalClosedPayload['outcome']>> = {
  [CAPACITY_PROPOSAL_STATUS.ACCEPTED]: 'accepted',
  [CAPACITY_PROPOSAL_STATUS.COUNTERED]: 'countered',
  [CAPACITY_PROPOSAL_STATUS.DECLINED]: 'declined',
  [CAPACITY_PROPOSAL_STATUS.EXPIRED]: 'expired',
  [CAPACITY_PROPOSAL_STATUS.CANCELLED]: 'cancelled',
  [CAPACITY_PROPOSAL_STATUS.SUPERSEDED]: 'superseded',
};

/** Off unless the deploy sets it to exactly `true`. */
export function capacityProposalEventsEnabled(): boolean {
  return process.env.CAPACITY_PROPOSAL_EVENTS_ENABLED === 'true';
}

/** The event for one stored proposal version. Drafts are not visible to the vendor and emit nothing. */
export function capacityProposalOutbox(item: CapacityProposalDdbItem): CapacityProposalOutboxDdbItem[] {
  if (!capacityProposalEventsEnabled()) return [];
  const base = {
    proposalId: item.proposalId,
    vendorId: item.vendorId,
    aggregateVersion: item.version,
    occurredAt: item.updatedAt,
  };
  const outcome = CLOSED_OUTCOME[item.status];
  const change = item.status === CAPACITY_PROPOSAL_STATUS.SENT
    ? { eventType: CAPACITY_PROPOSAL_SENT_EVENT_TYPE, payload: { ...base, responseDeadline: item.responseDeadline } }
    : outcome && { eventType: CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE, payload: { ...base, outcome } };
  if (!change) return [];

  const idempotencyKey = `${change.eventType}:${item.proposalId}:${item.version}`;
  const eventId = `evt_${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}`;
  return [{
    PK: VendorKeyBuilder.vendorPk(item.vendorId),
    SK: VendorKeyBuilder.capacityProposalOutboxSk(item.proposalId, item.version),
    entityType: CAPACITY_COMMITMENT_OUTBOX_ENTITY_TYPE,
    eventId,
    ...change,
    eventVersion: CAPACITY_PROPOSAL_EVENT_VERSION,
    idempotencyKey,
    correlationId: eventId,
    vendorId: item.vendorId,
    proposalId: item.proposalId,
    status: OUTBOX_STATUS.PENDING,
    publishAttempts: 0,
    createdAt: item.updatedAt,
    GSI1PK: VendorKeyBuilder.capacityEventPendingGsi1Pk(),
    GSI1SK: VendorKeyBuilder.capacityEventPendingGsi1Sk(item.updatedAt, eventId),
  }];
}
