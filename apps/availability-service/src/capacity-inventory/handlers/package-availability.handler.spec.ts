/* eslint-disable mvrx/no-direct-dynamodb, mvrx/no-controller-business-logic -- test-only: synthesizes DynamoDB stream records for the handler under test */
import '../testing/capacity-test-env.test-helper';

import type { DynamoDBRecord } from 'aws-lambda';
import { marshall } from '@aws-sdk/util-dynamodb';

import { BUCKET_STATUS } from '../domain/constants';
import { PackageAvailabilityRepository } from '../repositories/package-availability.repository';
import { PackageAvailabilityService } from '../services/package-availability.service';
import { FakeClock, testConfig } from '../testing/supply-fixtures.test-helper';
import { getPackageAvailability, getVendorPackageAvailability, reconcilePackageAvailability } from './package-availability-internal';
import { createPackageAvailabilityStreamHandler } from './package-availability-stream';

function serviceWith(invalidatePools: jest.Mock) {
  const service = new PackageAvailabilityService(new PackageAvailabilityRepository(), testConfig(), new FakeClock('2027-01-04T00:30:00.000Z'));
  jest.spyOn(service, 'invalidatePools').mockImplementation(invalidatePools);
  return service;
}

function bucketImage(poolId: string, overrides: Record<string, unknown> = {}) {
  return {
    PK: `CAPACITY_POOL#${poolId}#MONTH#2027-01`,
    SK: 'DATE#2027-01-06#CREW#crew-a#BLOCK#0900-1300',
    entityType: 'CapacityBucket',
    capacityPoolId: poolId,
    status: BUCKET_STATUS.ACTIVE,
    retired: false,
    availableMinutes: 216,
    sellableMinutes: 216,
    heldMinutes: 0,
    soldMinutes: 0,
    primaryOfferingId: 'offering-1',
    supportedOfferingIds: ['offering-1'],
    blockReasons: [],
    ...overrides,
  };
}

function record(sequence: string, oldImage: Record<string, unknown> | undefined, newImage: Record<string, unknown>): DynamoDBRecord {
  return {
    eventName: oldImage ? 'MODIFY' : 'INSERT',
    dynamodb: {
      SequenceNumber: sequence,
      ...(oldImage ? { OldImage: marshall(oldImage) as never } : {}),
      NewImage: marshall(newImage) as never,
    },
  };
}

describe('package availability handlers', () => {
  it('P5-T55 internal operations refuse API Gateway shaped events', async () => {
    for (const handler of [getPackageAvailability, getVendorPackageAvailability, reconcilePackageAvailability]) {
      expect(await handler({ requestContext: {}, body: '{}' } as never)).toEqual({
        error: { code: 'FORBIDDEN', message: 'Internal capacity API is not HTTP-accessible', statusCode: 403 },
      });
    }
    // A direct invoke with an invalid body is a validation error, never an infrastructure leak.
    expect(await getPackageAvailability({ communityId: 'community-1' } as never)).toMatchObject({ error: { code: 'VALIDATION_ERROR', statusCode: 400 } });
  });

  it('P5-T56 a failed invalidation reports every inventory record of the batch for retry; irrelevant records are not reported', async () => {
    const invalidatePools = jest.fn().mockRejectedValue(new Error('throttled'));
    const service = serviceWith(invalidatePools);
    const handler = createPackageAvailabilityStreamHandler(() => service);
    const response = await handler({
      Records: [
        record('001', bucketImage('pool-1'), bucketImage('pool-1', { heldMinutes: 45, availableMinutes: 171 })),
        record('002', undefined, { PK: 'COMMUNITY#community-1', SK: 'AVAILABILITY#x', entityType: 'PackageAvailabilityProjection' }),
        record('003', bucketImage('pool-2'), bucketImage('pool-2', { status: BUCKET_STATUS.SALES_BLOCKED, availableMinutes: 0 })),
      ],
    });
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: '001' }, { itemIdentifier: '003' }]);
  });

  it('P5-T57 each affected pool is invalidated once per batch and no-op changes are skipped', async () => {
    const invalidatePools = jest.fn().mockResolvedValue({ pools: 1, invalidated: 3 });
    const service = serviceWith(invalidatePools);
    const handler = createPackageAvailabilityStreamHandler(() => service);
    const held = bucketImage('pool-1', { heldMinutes: 45, availableMinutes: 171 });
    const response = await handler({
      Records: [
        record('001', bucketImage('pool-1'), held),
        record('002', bucketImage('pool-1', { SK: 'other' }), bucketImage('pool-1', { SK: 'other', heldMinutes: 90, availableMinutes: 126 })),
        record('003', held, bucketImage('pool-1', { heldMinutes: 0, soldMinutes: 45, availableMinutes: 171 })),
      ],
    });
    expect(response.batchItemFailures).toEqual([]);
    expect(invalidatePools).toHaveBeenCalledTimes(1);
    expect(invalidatePools).toHaveBeenCalledWith(['pool-1']);

    invalidatePools.mockClear();
    await handler({ Records: [record('004', held, bucketImage('pool-1', { heldMinutes: 0, soldMinutes: 45, availableMinutes: 171 }))] });
    expect(invalidatePools).not.toHaveBeenCalled();
  });
});
