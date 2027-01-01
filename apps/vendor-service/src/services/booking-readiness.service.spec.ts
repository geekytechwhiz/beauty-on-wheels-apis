import { ConditionalWriteConflictError, ForbiddenError } from '@api-hub/utils';
import type { LambdaRequest } from '@api-hub/utils';

import { env } from '../configs/env.config';
import type { BookingReadinessRecord } from '../domain/booking-readiness';
import { BookingReadinessService } from './booking-readiness.service';

const request = (userId: string, roles: string[] = []): LambdaRequest => ({
  pathParameters: { vendorId: 'vendor-1' },
  context: { authContext: { userId, roles }, userContext: { userId } },
} as unknown as LambdaRequest);

class MemoryReadiness {
  record: BookingReadinessRecord | null = null;
  saves = 0;
  failOnce = false;
  async find(): Promise<BookingReadinessRecord | null> {
    return this.record ? structuredClone(this.record) : null;
  }
  async save(record: BookingReadinessRecord, expectedRevision: number | null): Promise<void> {
    if (this.failOnce) {
      this.failOnce = false;
      throw new ConditionalWriteConflictError('conflict');
    }
    if ((this.record?.projectionRevision ?? null) !== expectedRevision) {
      throw new ConditionalWriteConflictError('revision');
    }
    this.record = structuredClone(record);
    this.saves += 1;
  }
}

const vendorPayload = {
  eventId: 'evt-vendor',
  vendorId: 'vendor-1',
  source: 'vendor-service',
  aggregateVersion: 2,
  occurredAt: '2026-10-26T08:00:00.000Z',
  transition: 'approved',
  detail: {
    fact: 'vendor',
    approvalStatus: 'ACTIVE',
    operationalStatus: 'ONLINE',
    onboardingComplete: true,
    businessProfileComplete: true,
    ownerUserId: 'owner-1',
    staffUserIds: ['staff-1'],
    activeCommunityCount: 1,
    applicablePricingCount: 1,
    teamConfigured: true,
    paymentsConfigured: false,
  },
};

describe('BookingReadinessService', () => {
  const store = new MemoryReadiness();
  const vendors = { getVendorById: jest.fn(), listVendors: jest.fn() };
  const service = new BookingReadinessService({
    readiness: store as never,
    vendors: vendors as never,
    now: () => '2026-10-26T08:00:00.000Z',
    publishVendor: jest.fn(),
  });

  beforeEach(() => {
    store.record = null;
    store.saves = 0;
    store.failOnce = false;
    vendors.getVendorById.mockReset();
  });

  it('ignores duplicate and stale facts', async () => {
    await service.apply(vendorPayload);
    expect(await service.apply(vendorPayload)).toBe('duplicate');
    expect(await service.apply({ ...vendorPayload, eventId: 'evt-old', aggregateVersion: 1 })).toBe('stale');
    expect(store.saves).toBe(1);
  });

  it('retries a conflicting write and keeps the newer fact', async () => {
    store.failOnce = true;
    await expect(service.apply(vendorPayload)).resolves.toBe('applied');
    expect(store.saves).toBe(1);
    expect(store.record?.vendor?.aggregateVersion).toBe(2);
  });

  it('fails with an explicit dependency error instead of invoking an empty function name', async () => {
    const lambda = { send: jest.fn() };
    const previous = {
      catalog: env.CATALOG_BOOKING_READINESS_FUNCTION,
      availability: env.AVAILABILITY_BOOKING_READINESS_FUNCTION,
    };
    env.CATALOG_BOOKING_READINESS_FUNCTION = '';
    env.AVAILABILITY_BOOKING_READINESS_FUNCTION = '  ';
    try {
      const reconciler = new BookingReadinessService({
        readiness: store as never,
        vendors: vendors as never,
            lambda: lambda as never,
        publishVendor: jest.fn().mockResolvedValue(null),
      });
      await expect(reconciler.reconcile('vendor-1')).rejects.toMatchObject({
        statusCode: 503,
        code: 'DEPENDENCY_NOT_CONFIGURED',
      });
      expect(lambda.send).not.toHaveBeenCalled();
    } finally {
      env.CATALOG_BOOKING_READINESS_FUNCTION = previous.catalog;
      env.AVAILABILITY_BOOKING_READINESS_FUNCTION = previous.availability;
    }
  });
});
