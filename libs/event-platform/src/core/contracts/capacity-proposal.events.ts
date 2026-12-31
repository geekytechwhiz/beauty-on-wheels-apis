import { z } from 'zod';

import { registerEventDefinition } from '../../governance/event-registry';
import { defineEvent } from '../schema/define-event';

export const CAPACITY_PROPOSAL_EVENT_SOURCE = 'vendor-service' as const;
export const CAPACITY_PROPOSAL_EVENT_VERSION = '1.0.0' as const;
export const CAPACITY_PROPOSAL_SENT_EVENT_TYPE = 'CapacityProposal.Sent' as const;
export const CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE = 'CapacityProposal.Closed' as const;

const id = z.string().min(1);
const proposal = {
  proposalId: id,
  vendorId: id,
  /** Version of the proposal after the change. */
  aggregateVersion: z.number().int().positive(),
  occurredAt: id,
};

/** The vendor has an offer to answer: a new one, or a revised one. Terms and prices stay in Vendor Service. */
export const CapacityProposalSentPayloadSchema = z.object({ ...proposal, responseDeadline: id }).strict();
export type CapacityProposalSentPayload = z.infer<typeof CapacityProposalSentPayloadSchema>;

/** The vendor no longer has anything to answer. */
export const CapacityProposalClosedPayloadSchema = z
  .object({ ...proposal, outcome: z.enum(['accepted', 'countered', 'declined', 'expired', 'cancelled', 'superseded']) })
  .strict();
export type CapacityProposalClosedPayload = z.infer<typeof CapacityProposalClosedPayloadSchema>;

const meta = <T extends string>(eventType: T) => ({
  eventType,
  eventVersion: CAPACITY_PROPOSAL_EVENT_VERSION,
  source: CAPACITY_PROPOSAL_EVENT_SOURCE,
  transport: 'eventbridge' as const,
});

export const CapacityProposalSentEvent = defineEvent(CapacityProposalSentPayloadSchema, meta(CAPACITY_PROPOSAL_SENT_EVENT_TYPE));
export const CapacityProposalClosedEvent = defineEvent(CapacityProposalClosedPayloadSchema, meta(CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE));

for (const eventType of [CAPACITY_PROPOSAL_SENT_EVENT_TYPE, CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE]) {
  registerEventDefinition({ ...meta(eventType), classification: 'domain', ownerTeam: 'vendor', compatibility: 'strict' });
}
