import { CapacityProposalClosedPayloadSchema, CapacityProposalSentPayloadSchema } from '@api-hub/event-platform';

import { NotificationRecipientsService } from '../services/notification-recipients.service';
import type { CapacityProposalDdbItem, CapacityProposalStatus } from './capacity-proposal';
import { capacityProposalOutbox } from './capacity-proposal-events';

const proposal = (status: CapacityProposalStatus, version = 1) => ({
  proposalId: 'proposal-1',
  vendorId: 'vendor-1',
  status,
  version,
  responseDeadline: '2027-01-10T12:00:00.000Z',
  proposedPayoutRate: { amountMinor: 321, currency: 'INR' },
  updatedAt: '2027-01-05T03:00:00.000Z',
}) as unknown as CapacityProposalDdbItem;

describe('capacity proposal events', () => {
  const saved = process.env.CAPACITY_PROPOSAL_EVENTS_ENABLED;
  beforeEach(() => { process.env.CAPACITY_PROPOSAL_EVENTS_ENABLED = 'true'; });
  afterAll(() => {
    if (saved === undefined) delete process.env.CAPACITY_PROPOSAL_EVENTS_ENABLED;
    else process.env.CAPACITY_PROPOSAL_EVENTS_ENABLED = saved;
  });

  it('writes nothing while the switch is off, or for a draft', () => {
    expect(capacityProposalOutbox(proposal('DRAFT'))).toEqual([]);
    delete process.env.CAPACITY_PROPOSAL_EVENTS_ENABLED;
    expect(capacityProposalOutbox(proposal('SENT'))).toEqual([]);
  });

  it('reports a sent proposal without its price, once per version', () => {
    const [first] = capacityProposalOutbox(proposal('SENT', 2));
    expect(first).toMatchObject({ eventType: 'CapacityProposal.Sent', status: 'pending', GSI1PK: expect.any(String) });
    expect(CapacityProposalSentPayloadSchema.parse(first.payload)).toMatchObject({ aggregateVersion: 2 });
    expect(JSON.stringify(first)).not.toContain('321');
    expect(capacityProposalOutbox(proposal('SENT', 2))[0].eventId).toBe(first.eventId);
    expect(capacityProposalOutbox(proposal('SENT', 3))[0].SK).not.toBe(first.SK);
  });

  it.each(['ACCEPTED', 'COUNTERED', 'DECLINED', 'EXPIRED', 'CANCELLED', 'SUPERSEDED'] as const)('closes a proposal that is %s', (status) => {
    const [item] = capacityProposalOutbox(proposal(status, 4));
    expect(CapacityProposalClosedPayloadSchema.parse(item.payload)).toMatchObject({ outcome: status.toLowerCase() });
  });
});

describe('notification recipients', () => {
  const service = (status = 'ACTIVE') => new NotificationRecipientsService(
    { getVendorById: async () => ({ vendorId: 'vendor-1', status, ownerUserId: 'owner-user' }) as never },
    { listAllCrews: async () => [
      { crewId: 'crew-1', vendorId: 'vendor-1', status: 'ACTIVE', staffIds: ['s1', 's2', 's3', 'gone'] },
      { crewId: 'crew-2', vendorId: 'vendor-1', status: 'INACTIVE', staffIds: ['s1'] },
    ] as never },
    { listAllStaff: async () => [
      { staffId: 's1', status: 'ACTIVE', userId: 'user-1', name: 'Name One', phoneNumber: '+910000000000' },
      { staffId: 's2', status: 'INACTIVE', userId: 'user-2' },
      { staffId: 's3', status: 'ACTIVE' },
    ] as never },
  );

  it('returns the manager and the active, linked members of active crews, by id only', async () => {
    expect(await service().get('vendor-1')).toEqual({
      vendorId: 'vendor-1',
      managerUserIds: ['owner-user'],
      crews: [{ crewId: 'crew-1', staff: [{ staffId: 's1', userId: 'user-1' }] }],
    });
  });

  it('returns nobody for a vendor that is not active', async () => {
    expect(await service('SUSPENDED').get('vendor-1')).toEqual({ vendorId: 'vendor-1', managerUserIds: [], crews: [] });
  });
});
