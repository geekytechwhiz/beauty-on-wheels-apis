import { ConditionalWriteConflictError } from '@api-hub/utils';

import { CAPACITY_COMMITMENT_STATUS } from '../domain/capacity-commitment';
import { CapacityProposalsRepository } from './capacity-proposals.repository';
import { VendorKeyBuilder } from '../utils/constants/vendor-key-builder';

describe('CapacityProposalsRepository.reserveSoldCapacity', () => {
  it('period path claims claimedPeriodQuantity against periodSupply (default)', async () => {
    const repo = new CapacityProposalsRepository();
    const transactWrite = jest
      .spyOn(repo as unknown as { transactWrite: () => Promise<void> }, 'transactWrite')
      .mockRejectedValue(new ConditionalWriteConflictError(new Error('oversold')));

    await expect(
      repo.reserveSoldCapacity({
        vendorId: 'vendor_1',
        commitmentId: 'cmt_1',
        quantity: 4,
        commitmentQuantity: 10,
        periodSupply: 30,
        idempotencyKey: 'plan-1',
        planId: 'plan-1',
      }),
    ).rejects.toBeInstanceOf(ConditionalWriteConflictError);

    expect(transactWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        TransactItems: expect.arrayContaining([
          expect.objectContaining({
            Update: expect.objectContaining({
              Key: {
                PK: VendorKeyBuilder.vendorPk('vendor_1'),
                SK: VendorKeyBuilder.capacityCommitmentSk('cmt_1'),
              },
              ConditionExpression: expect.stringContaining(
                'attribute_not_exists(claimedPeriodQuantity) OR claimedPeriodQuantity <= :maxClaimed',
              ),
              ExpressionAttributeValues: expect.objectContaining({
                ':delta': 4,
                ':maxClaimed': 26,
                ':holdingStatus0': CAPACITY_COMMITMENT_STATUS.ACTIVE,
                ':salesNotBlocked': false,
              }),
            }),
          }),
        ]),
      }),
    );

    transactWrite.mockRestore();
  });

  it('legacy daily path debits reservedSoldQuantity when consumesDailySlots is true', async () => {
    const repo = new CapacityProposalsRepository();
    const transactWrite = jest
      .spyOn(repo as unknown as { transactWrite: () => Promise<void> }, 'transactWrite')
      .mockRejectedValue(new ConditionalWriteConflictError(new Error('oversold')));

    await expect(
      repo.reserveSoldCapacity({
        vendorId: 'vendor_1',
        commitmentId: 'cmt_1',
        quantity: 4,
        commitmentQuantity: 10,
        consumesDailySlots: true,
        idempotencyKey: 'plan-1',
        planId: 'plan-1',
      }),
    ).rejects.toBeInstanceOf(ConditionalWriteConflictError);

    expect(transactWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        TransactItems: expect.arrayContaining([
          expect.objectContaining({
            Update: expect.objectContaining({
              ConditionExpression: expect.stringContaining(
                'reservedSoldQuantity <= :maxReserved',
              ),
              ExpressionAttributeValues: expect.objectContaining({
                ':delta': 4,
                ':commitmentQuantity': 10,
                ':maxReserved': 6,
              }),
            }),
          }),
        ]),
      }),
    );

    transactWrite.mockRestore();
  });
});

describe('CapacityProposalsRepository.reserveVisitSoldCapacity', () => {
  it('caps the day ledger by the commitment per-day quantity', async () => {
    const repo = new CapacityProposalsRepository();
    const transactWrite = jest
      .spyOn(repo as unknown as { transactWrite: () => Promise<void> }, 'transactWrite')
      .mockRejectedValue(new ConditionalWriteConflictError(new Error('day full')));

    await expect(
      repo.reserveVisitSoldCapacity({
        vendorId: 'vendor_1',
        commitmentId: 'cmt_1',
        commitmentQuantity: 5,
        planId: 'plan-1',
        visitId: 'visit-1',
        date: '2026-11-01',
        quantity: 2,
        startTime: '09:00',
        endTime: '09:30',
      }),
    ).rejects.toBeInstanceOf(ConditionalWriteConflictError);

    expect(transactWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        TransactItems: expect.arrayContaining([
          expect.objectContaining({
            Update: expect.objectContaining({
              Key: {
                PK: VendorKeyBuilder.vendorPk('vendor_1'),
                SK: VendorKeyBuilder.commitmentDaySoldSk('cmt_1', '2026-11-01'),
              },
              ExpressionAttributeValues: expect.objectContaining({
                ':qty': 2,
                ':maxReserved': 3,
              }),
            }),
          }),
          expect.objectContaining({
            ConditionCheck: expect.objectContaining({
              Key: {
                PK: VendorKeyBuilder.vendorPk('vendor_1'),
                SK: VendorKeyBuilder.capacityCommitmentSk('cmt_1'),
              },
              ConditionExpression: expect.stringContaining(
                'attribute_not_exists(salesBlocked) OR salesBlocked = :salesNotBlocked',
              ),
              ExpressionAttributeValues: { ':salesNotBlocked': false },
            }),
          }),
        ]),
      }),
    );

    transactWrite.mockRestore();
  });
});

describe('CapacityProposalsRepository salesBlocked guards', () => {
  function capture(repo: CapacityProposalsRepository) {
    return jest
      .spyOn(repo as unknown as { transactWrite: () => Promise<void> }, 'transactWrite')
      .mockResolvedValue(undefined);
  }

  it.each([false, true])('guards new plan claims (consumesDailySlots=%s)', async (consumesDailySlots) => {
    const repo = new CapacityProposalsRepository();
    const transactWrite = capture(repo);
    await repo.reserveSoldCapacity({
      vendorId: 'vendor_1',
      commitmentId: 'cmt_1',
      quantity: 1,
      commitmentQuantity: 10,
      periodSupply: 10,
      consumesDailySlots,
      idempotencyKey: 'plan-1',
      planId: 'plan-1',
    });
    const items = (transactWrite.mock.calls[0] as unknown as [{ TransactItems: Array<{ Update?: { ConditionExpression: string; ExpressionAttributeValues: Record<string, unknown> } }> }])[0].TransactItems;
    const update = items.find((item) => item.Update)?.Update;
    expect(update?.ConditionExpression).toContain(
      '(attribute_not_exists(salesBlocked) OR salesBlocked = :salesNotBlocked)',
    );
    expect(update?.ExpressionAttributeValues[':salesNotBlocked']).toBe(false);
  });

  it('does not guard releases, which must succeed on a sales-blocked commitment', async () => {
    const repo = new CapacityProposalsRepository();
    const transactWrite = capture(repo);
    await repo.releaseSoldCapacity({
      vendorId: 'vendor_1',
      commitmentId: 'cmt_1',
      quantity: 1,
      planId: 'plan-1',
      consumesDailySlots: false,
    });
    expect(JSON.stringify(transactWrite.mock.calls[0])).not.toContain('salesBlocked');
  });
});
