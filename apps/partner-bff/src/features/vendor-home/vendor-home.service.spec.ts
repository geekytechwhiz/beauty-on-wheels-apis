import { BaseError, ForbiddenError } from '@api-hub/utils';

import type { AvailabilityInternalClient } from '../../clients/availability-internal.client';
import type {
  PartnerActor,
  PartnerInternalClient,
  VendorContextSource,
  VendorHomeSummarySource,
} from '../../clients/partner-internal.client';
import { VendorHomeService } from './vendor-home.service';

const now = new Date('2026-11-13T12:00:00+05:30');

const ownerActor: PartnerActor = {
  userId: 'owner-1',
  vendorId: 'vendor-1',
  roles: ['VENDOR'],
  permissions: ['communities:manage'],
  correlationId: 'c-1',
};

const staffActor: PartnerActor = {
  userId: 'staff-1',
  vendorId: 'vendor-1',
  roles: ['BUDDY'],
  permissions: ['visits:view'],
  correlationId: 'c-1',
};

function ownerContext(
  overrides: Partial<VendorContextSource> = {},
): VendorContextSource {
  return {
    hasVendor: true,
    vendorId: 'vendor-1',
    status: 'ACTIVE',
    nextAction: 'OPEN_VENDOR_DASHBOARD',
    membership: {
      role: 'owner',
      permissions: [
        'visits:view',
        'visits:publish',
        'visits:manage',
        'communities:view',
        'communities:manage',
      ],
    },
    detailsAcceptance: { accepted: true, profileRevision: 1 },
    ...overrides,
  };
}

function staffContext(): VendorContextSource {
  return {
    hasVendor: true,
    vendorId: 'vendor-1',
    status: 'ACTIVE',
    nextAction: 'OPEN_VENDOR_DASHBOARD',
    membership: {
      role: 'staff',
      staffId: 'staff-1',
      permissions: ['visits:view'],
    },
  };
}

function homeSummary(): VendorHomeSummarySource {
  return {
    vendorId: 'vendor-1',
    timezone: 'Asia/Kolkata',
    date: '2026-11-13',
    today: {
      visits: {
        total: 4,
        completed: 1,
        inProgress: 1,
        notStarted: 1,
        blocked: 1,
        missed: 0,
        cancelled: 0,
      },
      crew: { assigned: 2, unassigned: 1 },
      completion: { completed: 1, total: 4, percentage: 25 },
      needsAttention: [
        {
          communityId: 'community-1',
          visitWindowId: 'window-1',
          visitCount: 1,
          blockedCount: 1,
          unassignedCount: 0,
        },
      ],
    },
    tomorrow: {
      date: '2026-11-14',
      totalVisits: 2,
      assignedVisits: 1,
      unassignedVisits: 1,
    },
    upcoming: {
      fromDate: '2026-11-14',
      toDate: '2026-11-16',
      days: [
        {
          date: '2026-11-14',
          totalVisits: 2,
          assignedVisits: 1,
          unassignedVisits: 1,
          communities: [{ communityId: 'community-1', visitCount: 1, unassignedCount: 1 }],
        },
      ],
    },
  };
}

function client(overrides: Partial<PartnerInternalClient> = {}): PartnerInternalClient {
  return {
    resolveOperationalAccess: jest.fn(),
    readBooking: jest.fn(),
    readVendor: jest.fn(async () => ({
      vendorContext: ownerContext(),
      sourceAsOf: now.toISOString(),
    })),
    readCapacityCommitments: jest.fn(async () => []),
    readHomeSummary: jest.fn(async () => homeSummary()),
    ...overrides,
  };
}

describe('VendorHomeService', () => {
  it('returns a complete home response for a vendor owner', async () => {
    const stub = client({
      readVendor: jest.fn(async (_actor, query) => {
        if (query.includeVendorContext) {
          return { vendorContext: ownerContext(), sourceAsOf: now.toISOString() };
        }
        if (query.includeProposals) {
          return {
            proposals: [
              {
                proposalId: 'cpr_1',
                communityId: 'community-1',
                quantity: 3,
                status: 'SENT',
                responseDeadline: '2026-11-20T00:00:00.000Z',
                packageScope: { offeringId: 'pkg' },
                serviceWindow: { startDate: '2026-11-21' },
              },
            ],
            sourceAsOf: now.toISOString(),
          };
        }
        return {
          commitments: [
            {
              commitmentId: 'cmt_1',
              communityId: 'community-1',
              quantity: 5,
              reservedSoldQuantity: 1,
              status: 'ACTIVE',
              window: {
                startDate: '2026-11-01',
                endDate: '2026-11-30',
                dailyWindow: { startTime: '09:00', endTime: '13:00' },
              },
              scope: { offeringId: 'pkg' },
              rate: { amountMinor: 1000, currency: 'INR' },
            },
            {
              commitmentId: 'cmt_cancelled',
              communityId: 'community-1',
              quantity: 2,
              reservedSoldQuantity: 0,
              status: 'CANCELLED',
              window: {
                startDate: '2026-10-01',
                endDate: '2026-10-31',
                dailyWindow: { startTime: '09:00', endTime: '13:00' },
              },
            },
          ],
          sourceAsOf: now.toISOString(),
        };
      }),
    });

    const result = await new VendorHomeService(stub, () => now).get(ownerActor, {
      upcomingDays: 3,
    });

    expect(result.vendor).toMatchObject({
      vendorId: 'vendor-1',
      membership: { role: 'owner' },
      nextAction: 'OPEN_VENDOR_DASHBOARD',
    });
    expect(result.home).toMatchObject({
      date: '2026-11-13',
      today: {
        visits: { total: 4, scheduled: 1, blocked: 1 },
        completion: { percentage: 25 },
      },
      tomorrow: {
        totalVisits: 2,
        assignedVisits: 1,
        unassignedVisits: 1,
      },
      upcoming: {
        days: [
          {
            totalVisits: 2,
            assignedVisits: 1,
            unassignedVisits: 1,
            communities: [
              { communityId: 'community-1', visitCount: 1, unassignedCount: 1 },
            ],
          },
        ],
      },
    });
    expect(result.home?.today.needsAttention[0]).not.toHaveProperty('communityName');
    expect(stub.readHomeSummary).toHaveBeenCalledWith(ownerActor, { upcomingDays: 3 });
    expect(result.capacity.pendingProposals).toHaveLength(1);
    expect(result.capacity.pendingProposals[0]).toMatchObject({
      actionable: true,
      isPastDeadline: false,
      status: 'SENT',
    });
    expect(result.capacity.commitments.map((item) => item.commitmentId)).toEqual([
      'cmt_1',
    ]);
    expect(result.meta).toMatchObject({
      partialData: false,
      unavailableSections: [],
      dashboardEligible: true,
    });
    expect(JSON.stringify(result)).not.toContain('idempotencyKey');
    expect(JSON.stringify(result)).not.toContain('GSI1PK');
  });

  it('scopes authorized staff without loading owner-only home summary', async () => {
    const stub = client({
      readVendor: jest.fn(async () => ({
        vendorContext: staffContext(),
        sourceAsOf: now.toISOString(),
      })),
      readHomeSummary: jest.fn(async () => {
        throw new Error('should not be called');
      }),
    });

    const result = await new VendorHomeService(stub, () => now).get(staffActor, {
      upcomingDays: 3,
    });

    expect(result.vendor.membership.role).toBe('staff');
    expect(result.home).toBeNull();
    expect(result.capacity.pendingProposals).toEqual([]);
    expect(result.meta).toMatchObject({
      partialData: true,
      unavailableSections: ['home'],
      dashboardEligible: true,
    });
    expect(stub.readHomeSummary).not.toHaveBeenCalled();
  });

  it('omits operational data when nextAction is not dashboard-eligible', async () => {
    const stub = client({
      readVendor: jest.fn(async () => ({
        vendorContext: ownerContext({ nextAction: 'ACCEPT_VENDOR_DETAILS' }),
        sourceAsOf: now.toISOString(),
      })),
      readHomeSummary: jest.fn(async () => {
        throw new Error('should not be called');
      }),
    });

    const result = await new VendorHomeService(stub, () => now).get(ownerActor, {
      upcomingDays: 3,
    });

    expect(result.home).toBeNull();
    expect(result.capacity).toEqual({ pendingProposals: [], commitments: [] });
    expect(result.meta.dashboardEligible).toBe(false);
    expect(stub.readHomeSummary).not.toHaveBeenCalled();
  });

  it('rejects an overview-shaped homeSummary payload missing today.visits', async () => {
    const stub = client({
      readHomeSummary: jest.fn(async () => ({
        timezone: 'Asia/Kolkata',
        days: [{ date: '2026-11-13', visits: [], progress: {} }],
        issues: [],
        issuesAvailable: true,
        sourceAsOf: now.toISOString(),
      }) as never),
    });

    await expect(
      new VendorHomeService(stub, () => now).get(ownerActor, { upcomingDays: 3 }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'DEPENDENCY_UNAVAILABLE',
      message: expect.stringContaining('today.visits'),
    });
  });

  it('maps SENT proposals as actionable before the deadline', async () => {
    const stub = client({
      readVendor: jest.fn(async (_actor, query) => {
        if (query.includeVendorContext) {
          return { vendorContext: ownerContext(), sourceAsOf: now.toISOString() };
        }
        if (query.includeProposals) {
          return {
            proposals: [
              {
                proposalId: 'cpr_sent',
                communityId: 'community-1',
                quantity: 2,
                status: 'SENT',
                responseDeadline: '2026-11-20T00:00:00.000Z',
              },
            ],
            sourceAsOf: now.toISOString(),
          };
        }
        return { commitments: [], sourceAsOf: now.toISOString() };
      }),
    });
    const result = await new VendorHomeService(stub, () => now).get(ownerActor, {
      upcomingDays: 3,
    });
    expect(result.capacity.pendingProposals[0]).toMatchObject({
      status: 'SENT',
      actionable: true,
      isPastDeadline: false,
    });
  });

  it('maps COUNTERED proposals that still require vendor action', async () => {
    const stub = client({
      readVendor: jest.fn(async (_actor, query) => {
        if (query.includeVendorContext) {
          return { vendorContext: ownerContext(), sourceAsOf: now.toISOString() };
        }
        if (query.includeProposals) {
          return {
            proposals: [
              {
                proposalId: 'cpr_counter',
                communityId: 'community-1',
                quantity: 2,
                status: 'COUNTERED',
                responseDeadline: '2026-11-20T00:00:00.000Z',
                counter: { quantity: 1 },
              },
            ],
            sourceAsOf: now.toISOString(),
          };
        }
        return { commitments: [], sourceAsOf: now.toISOString() };
      }),
    });
    const result = await new VendorHomeService(stub, () => now).get(ownerActor, {
      upcomingDays: 3,
    });
    expect(result.capacity.pendingProposals[0]).toMatchObject({
      status: 'COUNTERED',
      actionable: true,
      counter: { quantity: 1 },
    });
  });

  it('marks expired proposal deadlines as isPastDeadline', async () => {
    const stub = client({
      readVendor: jest.fn(async (_actor, query) => {
        if (query.includeVendorContext) {
          return { vendorContext: ownerContext(), sourceAsOf: now.toISOString() };
        }
        if (query.includeProposals) {
          return {
            proposals: [
              {
                proposalId: 'cpr_late',
                communityId: 'community-1',
                quantity: 2,
                status: 'SENT',
                responseDeadline: '2026-11-01T00:00:00.000Z',
              },
            ],
            sourceAsOf: now.toISOString(),
          };
        }
        return { commitments: [], sourceAsOf: now.toISOString() };
      }),
    });
    const result = await new VendorHomeService(stub, () => now).get(ownerActor, {
      upcomingDays: 3,
    });
    expect(result.capacity.pendingProposals[0]).toMatchObject({
      actionable: false,
      isPastDeadline: true,
    });
  });

  it('includes ACTIVE and CHANGE_PENDING commitments and excludes inactive history', async () => {
    const stub = client({
      readVendor: jest.fn(async (_actor, query) => {
        if (query.includeVendorContext) {
          return { vendorContext: ownerContext(), sourceAsOf: now.toISOString() };
        }
        if (query.includeProposals) {
          return { proposals: [], sourceAsOf: now.toISOString() };
        }
        return {
          commitments: [
            {
              commitmentId: 'active',
              communityId: 'c1',
              quantity: 1,
              reservedSoldQuantity: 0,
              status: 'ACTIVE',
              window: {
                startDate: '2026-11-01',
                endDate: '2026-11-30',
                dailyWindow: { startTime: '09:00', endTime: '13:00' },
              },
            },
            {
              commitmentId: 'pending',
              communityId: 'c1',
              quantity: 1,
              reservedSoldQuantity: 0,
              status: 'CHANGE_PENDING',
              window: {
                startDate: '2026-11-01',
                endDate: '2026-11-30',
                dailyWindow: { startTime: '09:00', endTime: '13:00' },
              },
            },
            {
              commitmentId: 'reduced',
              communityId: 'c1',
              quantity: 1,
              reservedSoldQuantity: 0,
              status: 'REDUCED',
              window: {
                startDate: '2026-11-01',
                endDate: '2026-11-30',
                dailyWindow: { startTime: '09:00', endTime: '13:00' },
              },
            },
          ],
          sourceAsOf: now.toISOString(),
        };
      }),
    });
    const result = await new VendorHomeService(stub, () => now).get(ownerActor, {
      upcomingDays: 3,
    });
    expect(result.capacity.commitments.map((item) => item.status).sort()).toEqual([
      'ACTIVE',
      'CHANGE_PENDING',
    ]);
  });

  it('returns a partial response when proposals fail', async () => {
    const stub = client({
      readVendor: jest.fn(async (_actor, query) => {
        if (query.includeVendorContext) {
          return { vendorContext: ownerContext(), sourceAsOf: now.toISOString() };
        }
        if (query.includeProposals) {
          throw new BaseError('proposals down', 502, 'DEPENDENCY_UNAVAILABLE');
        }
        return {
          commitments: [
            {
              commitmentId: 'cmt_1',
              communityId: 'c1',
              quantity: 1,
              reservedSoldQuantity: 0,
              status: 'ACTIVE',
              window: {
                startDate: '2026-11-01',
                endDate: '2026-11-30',
                dailyWindow: { startTime: '09:00', endTime: '13:00' },
              },
            },
          ],
          sourceAsOf: now.toISOString(),
        };
      }),
    });
    const result = await new VendorHomeService(stub, () => now).get(ownerActor, {
      upcomingDays: 3,
    });
    expect(result.home).not.toBeNull();
    expect(result.capacity.commitments).toHaveLength(1);
    expect(result.meta).toMatchObject({
      partialData: true,
      unavailableSections: ['capacity.pendingProposals'],
    });
  });

  it('returns a partial response when commitments fail', async () => {
    const stub = client({
      readVendor: jest.fn(async (_actor, query) => {
        if (query.includeVendorContext) {
          return { vendorContext: ownerContext(), sourceAsOf: now.toISOString() };
        }
        if (query.includeProposals) {
          return { proposals: [], sourceAsOf: now.toISOString() };
        }
        throw new BaseError('commitments down', 502, 'DEPENDENCY_UNAVAILABLE');
      }),
    });
    const result = await new VendorHomeService(stub, () => now).get(ownerActor, {
      upcomingDays: 3,
    });
    expect(result.home).not.toBeNull();
    expect(result.meta).toMatchObject({
      partialData: true,
      unavailableSections: ['capacity.commitments'],
    });
  });

  it('fails closed when core home summary fails for an eligible owner', async () => {
    const stub = client({
      readHomeSummary: jest.fn(async () => {
        throw new BaseError('booking down', 502, 'DEPENDENCY_UNAVAILABLE');
      }),
    });
    await expect(
      new VendorHomeService(stub, () => now).get(ownerActor, { upcomingDays: 3 }),
    ).rejects.toMatchObject({ statusCode: 502, code: 'DEPENDENCY_UNAVAILABLE' });
  });

   

  describe('Phase 8.4 G-07 operations section', () => {
    const readiness = {
      vendorId: 'vendor-1',
      status: 'attention' as const,
      reasonCodes: ['obligationsNotReconciled'],
      truncated: false,
      pools: [{
        capacityPoolId: 'pool-1',
        communityId: 'community-1',
        crewIds: ['crew-1'],
        inventoryMode: 'shadow',
        generationStatus: 'ready',
        consistent: true,
        obligationCoverage: 'notReconciled',
        range: { fromDate: '2026-11-13', toDate: '2026-11-19' },
        readiness: {
          status: 'attention' as const,
          reasonCodes: ['obligationsNotReconciled'],
          openConflicts: { count: 1, truncated: false },
          totals: {
            sellableMinutes: 960, heldMinutes: 0, soldMinutes: 240, renewalReservedMinutes: 60,
            availableMinutes: 720, deficitMinutes: 0, salesBlockedMinutes: 0, supplyConflictMinutes: 0,
            pendingMigrationMinutes: 0, overcommittedBuckets: 0,
          },
        },
      }],
    };
    const staffDay = {
      vendorId: 'vendor-1',
      fromDate: '2026-11-13',
      toDate: '2026-11-13',
      rosterAvailable: true,
      days: [{ date: '2026-11-13', summary: { available: 3, unavailable: 1, notConfirmed: 2 }, staff: [] }],
    };
    const availability = (overrides: Partial<AvailabilityInternalClient> = {}): AvailabilityInternalClient => ({
      getVendorCapacityReadiness: jest.fn(async () => readiness),
      getVendorStaffAvailability: jest.fn(async () => staffDay),
      ...overrides,
    });

    it('adds readiness and today staff availability for an owner', async () => {
      const source = availability();
      const result = await new VendorHomeService(client(), () => now, source).get(ownerActor, { upcomingDays: 3 });
      expect(result.operations).toEqual({
        capacityReadiness: {
          status: 'attention',
          reasonCodes: ['obligationsNotReconciled'],
          pools: [{
            capacityPoolId: 'pool-1',
            communityId: 'community-1',
            status: 'attention',
            reasonCodes: ['obligationsNotReconciled'],
            range: { fromDate: '2026-11-13', toDate: '2026-11-19' },
            unit: 'minutes',
            sellableMinutes: 960,
            soldMinutes: 240,
            heldMinutes: 0,
            renewalReservedMinutes: 60,
            availableMinutes: 720,
            openConflictCount: 1,
          }],
        },
        staffAvailability: { date: '2026-11-13', rosterAvailable: true, available: 3, unavailable: 1, notConfirmed: 2 },
      });
      expect(source.getVendorStaffAvailability).toHaveBeenCalledWith({ vendorId: 'vendor-1', fromDate: '2026-11-13', toDate: '2026-11-13' });
      expect(result.meta.partialData).toBe(false);
    });

    it('marks failed operations sections unavailable instead of reporting zeros', async () => {
      const result = await new VendorHomeService(client(), () => now, availability({
        getVendorCapacityReadiness: jest.fn(async () => { throw new BaseError('down', 502, 'DEPENDENCY_UNAVAILABLE'); }),
        getVendorStaffAvailability: jest.fn(async () => { throw new BaseError('down', 502, 'DEPENDENCY_UNAVAILABLE'); }),
      })).get(ownerActor, { upcomingDays: 3 });
      expect(result.home).not.toBeNull();
      expect(result.operations).toEqual({ capacityReadiness: null, staffAvailability: null });
      expect(result.meta).toMatchObject({
        partialData: true,
        unavailableSections: ['operations.capacityReadiness', 'operations.staffAvailability'],
      });
    });

    it('never loads colleagues availability or readiness for staff without capacity permission', async () => {
      const source = availability();
      const stub = client({
        readVendor: jest.fn(async () => ({ vendorContext: staffContext(), sourceAsOf: now.toISOString() })),
      });
      const result = await new VendorHomeService(stub, () => now, source).get(staffActor, { upcomingDays: 3 });
      expect(result.operations).toEqual({ capacityReadiness: null, staffAvailability: null });
      expect(source.getVendorStaffAvailability).not.toHaveBeenCalled();
      expect(source.getVendorCapacityReadiness).not.toHaveBeenCalled();
      expect(result.meta.unavailableSections).toEqual(['home']);
    });

    it('returns empty operations for a vendor that is not dashboard-eligible', async () => {
      const source = availability();
      const stub = client({
        readVendor: jest.fn(async () => ({ vendorContext: ownerContext({ nextAction: 'COMPLETE_ONBOARDING' }), sourceAsOf: now.toISOString() })),
      });
      const result = await new VendorHomeService(stub, () => now, source).get(ownerActor, { upcomingDays: 3 });
      expect(result.operations).toEqual({ capacityReadiness: null, staffAvailability: null });
      expect(source.getVendorCapacityReadiness).not.toHaveBeenCalled();
    });
  });
});
