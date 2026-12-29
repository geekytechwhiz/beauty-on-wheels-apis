import type {
  AvailabilityInternalClient,
  VendorCapacityReadiness,
  VendorStaffAvailability,
} from '../../clients/availability-internal.client';
import type {
  ManagerPlanningPage,
  PartnerActor,
  PartnerInternalClient,
  VendorManagerData,
} from '../../clients/partner-internal.client';
import {
  ManagerPlanningService,
  parseManagerPlanningQuery,
} from './manager-planning.service';

const actor: PartnerActor = {
  userId: 'user-1',
  vendorId: 'vendor-1',
  roles: ['manager'],
  permissions: [],
  correlationId: 'c-1',
};
const sourceAsOf = '2026-11-13T06:30:00.000Z';

const planning: ManagerPlanningPage = {
  timezone: 'Asia/Kolkata',
  date: '2026-11-14',
  tab: 'availability',
  sourceAsOf,
  nextCursor: null,
  hasMore: false,
  counts: { scheduled: 3, assigned: 2, unassigned: 1 },
  crewCapacity: [{ crewId: 'crew-1', committedVisits: 10, assignedVisits: 2, availableVisits: 8 }],
  capacityWorkload: {
    unit: 'minutes',
    scheduledWorkloadMinutes: 180,
    assignedWorkloadMinutes: 120,
    unassignedWorkloadMinutes: 60,
    renewalReservedWorkloadMinutes: 45,
    scheduledVisitCount: 3,
    assignedVisitCount: 2,
    assignedCapacityUnits: 4,
  },
  summary: {
    expected: 3,
    completed: 0,
    inProgress: 0,
    notStarted: 2,
    blocked: 0,
    unassigned: 1,
    missed: 0,
    cancelled: 0,
  },
  items: [],
};

const client: PartnerInternalClient = {
  resolveOperationalAccess: jest.fn(),
  readBooking: jest.fn(async () => planning),
  readVendor: jest.fn(
    async () =>
      ({
        crews: [
          {
            crewId: 'crew-1',
            vendorId: 'vendor-1',
            name: 'Crew One',
            vanLabel: 'Van One',
            status: 'ACTIVE',
            availabilityStatus: 'AVAILABLE',
            capacityPerDay: 4,
            staff: [
              { staffId: 'staff-1', name: 'Ravi', status: 'ACTIVE' },
              { staffId: 'staff-2', name: 'Meena', status: 'ACTIVE' },
            ],
          },
        ],
        commitments: [
          {
            commitmentId: 'commitment-1',
            communityId: 'community-1',
            quantity: 4,
            reservedSoldQuantity: 0,
            status: 'ACTIVE',
            window: {
              startDate: '2026-11-14',
              endDate: '2026-11-14',
              dailyWindow: { startTime: '09:00', endTime: '18:00' },
            },
          },
        ],
        sourceAsOf,
      }) as VendorManagerData,
  ),
  readCapacityCommitments: jest.fn(async () => []),
  readHomeSummary: jest.fn(),
};

const readiness: VendorCapacityReadiness = {
  vendorId: 'vendor-1',
  status: 'attention',
  reasonCodes: ['obligationsNotReconciled'],
  truncated: false,
  pools: [
    {
      capacityPoolId: 'pool-1',
      communityId: 'community-1',
      crewIds: ['crew-1'],
      inventoryMode: 'shadow',
      generationStatus: 'ready',
      consistent: true,
      obligationCoverage: 'notReconciled',
      range: { fromDate: '2026-11-14', toDate: '2026-11-14' },
      readiness: {
        status: 'attention',
        reasonCodes: ['obligationsNotReconciled'],
        openConflicts: { count: 0, truncated: false },
        totals: {
          sellableMinutes: 480,
          heldMinutes: 30,
          soldMinutes: 120,
          renewalReservedMinutes: 45,
          availableMinutes: 330,
          deficitMinutes: 0,
          salesBlockedMinutes: 0,
          supplyConflictMinutes: 0,
          pendingMigrationMinutes: 0,
          overcommittedBuckets: 0,
        },
      },
    },
  ],
};

const staffAvailability: VendorStaffAvailability = {
  vendorId: 'vendor-1',
  fromDate: '2026-11-14',
  toDate: '2026-11-14',
  rosterAvailable: true,
  days: [
    {
      date: '2026-11-14',
      summary: { available: 1, unavailable: 1, notConfirmed: 0 },
      staff: [
        { staffId: 'staff-1', date: '2026-11-14', status: 'available', crewIds: ['crew-1'], onActiveCrew: true },
        { staffId: 'staff-2', date: '2026-11-14', status: 'unavailable', reason: 'leave', crewIds: ['crew-1'], onActiveCrew: true },
      ],
    },
  ],
};

function availabilityClient(overrides: Partial<AvailabilityInternalClient> = {}): AvailabilityInternalClient {
  return {
    getVendorCapacityReadiness: jest.fn(async () => readiness),
    getVendorStaffAvailability: jest.fn(async () => staffAvailability),
    ...overrides,
  };
}

describe('ManagerPlanningService', () => {
  it.each([
    [[], { status: 'AVAILABLE', unit: 'visits', committed: 0, assigned: 0, available: 0 }],
    [null, { status: 'UNAVAILABLE', reason: 'DEPENDENCY_UNAVAILABLE' }],
    [undefined, { status: 'UNAVAILABLE', reason: 'DEPENDENCY_UNAVAILABLE' }],
  ])('separates a crew with no commitment from unknown capacity (%p)', async (crewCapacity, expected) => {
    const service = new ManagerPlanningService({ ...client, readBooking: jest.fn(async () => ({ ...planning, crewCapacity })) }, () => new Date(sourceAsOf));
    const result = await service.get(actor, parseManagerPlanningQuery({ date: '2026-11-14', tab: 'availability' }, new Date(sourceAsOf)));
    expect(result.data.items[0]).toMatchObject({ visitCapacity: expected });
  });

  it('returns only the availability tab, while using whole-scope aggregates for capacity', async () => {
    const query = parseManagerPlanningQuery(
      { date: '2026-11-14', tab: 'availability', pageSize: '10' },
      new Date(sourceAsOf),
    );
    const availability = availabilityClient();
    const result = await new ManagerPlanningService(
      client,
      () => new Date(sourceAsOf),
      availability,
    ).get(actor, query);
    expect(availability.getVendorCapacityReadiness).toHaveBeenCalledWith({
      vendorId: 'vendor-1',
      fromDate: '2026-11-14',
      toDate: '2026-11-14',
    });
    expect(result.data).toMatchObject({
      counts: { scheduled: 3, assigned: 2, unassigned: 1 },
      tab: 'availability',
      staffAvailability: {
        date: '2026-11-14',
        rosterAvailable: true,
        summary: { available: 1, unavailable: 1, notConfirmed: 0 },
      },
    });
    expect(result.data.items).toEqual([
      expect.objectContaining({
        crewId: 'crew-1',
        members: [
          expect.objectContaining({ staffId: 'staff-1', dayAvailability: { status: 'available' } }),
          expect.objectContaining({ staffId: 'staff-2', dayAvailability: { status: 'unavailable', reason: 'leave' } }),
        ],
        datedAvailabilityConfirmation: {
          status: 'AVAILABLE',
          date: '2026-11-14',
          activeMemberCount: 2,
          available: 1,
          unavailable: 1,
          notConfirmed: 0,
          confirmed: false,
        },
        availabilityStatus: 'AVAILABLE',
        pointOfContact: { status: 'UNAVAILABLE', reason: 'NOT_SUPPORTED' },
        visitCapacity: { status: 'AVAILABLE', unit: 'visits', committed: 10, assigned: 2, available: 8 },
      }),
    ]);
    expect(result.sections.staffAvailability).toEqual({ available: true });
    expect(result.data.capacity).toMatchObject({
      acceptedCommitmentCapacity: 4,
      commitments: [
        expect.objectContaining({
          commitmentId: 'commitment-1',
          status: 'ACTIVE',
        }),
      ],
      configuredCapacity: {
        status: 'AVAILABLE',
        legacyVisitLimitPerDay: 4,
        capacityPerDay: 4,
        capacityUnit: 'legacyVisitLimit',
        eligibleCrewCount: 1,
      },
      effectiveOperationalCapacity: {
        status: 'AVAILABLE',
        unit: 'minutes',
        source: 'availabilityV2',
        readinessStatus: 'attention',
        reasonCodes: ['obligationsNotReconciled'],
        sellableMinutes: 480,
        soldMinutes: 120,
        heldMinutes: 30,
        renewalReservedMinutes: 45,
        availableMinutes: 330,
        scheduledWorkloadMinutes: 180,
        assignedWorkloadMinutes: 120,
        unassignedWorkloadMinutes: 60,
        renewalReservedWorkloadMinutes: 45,
      },
    });
    expect(JSON.stringify(result)).not.toContain('THIRTY_MINUTE_SLOT');
    expect(result.sections.capacity).toMatchObject({ available: true });
    expect(result.sections.capacityCommitments).toMatchObject({
      available: true,
    });
  });

  it('validates tab filters', () => {
    expect(() =>
      parseManagerPlanningQuery({ tab: 'all' }, new Date(sourceAsOf)),
    ).toThrow('tab must be unassigned, assigned, or availability');
  });

  it('keeps crew capacity available when optional commitment data is unavailable', async () => {
    const partial: PartnerInternalClient = {
      ...client,
      readVendor: jest.fn(
        async () =>
          ({
            crews: [
              {
                crewId: 'crew-1',
                vendorId: 'vendor-1',
                name: 'Crew One',
                vanLabel: 'Van One',
                status: 'ACTIVE',
                availabilityStatus: 'AVAILABLE',
                capacityPerDay: 4,
                staff: [],
              },
            ],
            unavailableSections: ['commitments'],
            sourceAsOf,
          }) as VendorManagerData,
      ),
    };
    const query = parseManagerPlanningQuery(
      { date: '2026-11-14', tab: 'availability' },
      new Date(sourceAsOf),
    );
    const result = await new ManagerPlanningService(
      partial,
      () => new Date(sourceAsOf),
      availabilityClient(),
    ).get(actor, query);
    expect(result.data.capacity).toMatchObject({
      acceptedCommitmentCapacity: null,
      commitments: null,
      configuredCapacity: { status: 'AVAILABLE', capacityPerDay: 4 },
      effectiveOperationalCapacity: {
        status: 'AVAILABLE',
        availableMinutes: 330,
      },
    });
    expect(result.sections.capacity).toMatchObject({ available: true });
  });

  it('preserves the required planning result when optional vendor display data fails', async () => {
    const unavailable: PartnerInternalClient = {
      ...client,
      readVendor: jest.fn(async () => {
        throw new Error('Vendor unavailable');
      }),
    };
    const query = parseManagerPlanningQuery(
      { date: '2026-11-14', tab: 'availability' },
      new Date(sourceAsOf),
    );
    const result = await new ManagerPlanningService(
      unavailable,
      () => new Date(sourceAsOf),
      availabilityClient(),
    ).get(actor, query);
    expect(result.sections).toMatchObject({
      planning: { available: true },
      crews: { available: false },
      capacity: { available: true },
    });
    expect(result.data.capacity).toMatchObject({
      acceptedCommitmentCapacity: null,
      configuredCapacity: { reason: 'DEPENDENCY_UNAVAILABLE' },
    });
  });

  describe('Phase 8.4 G-02 / G-08', () => {
    const query = () => parseManagerPlanningQuery({ date: '2026-11-14', tab: 'availability' }, new Date(sourceAsOf));

    it('reports unknown capacity, not zero, when Availability cannot answer', async () => {
      const result = await new ManagerPlanningService(client, () => new Date(sourceAsOf), availabilityClient({
        getVendorCapacityReadiness: jest.fn(async () => { throw new Error('down'); }),
        getVendorStaffAvailability: jest.fn(async () => { throw new Error('down'); }),
      })).get(actor, query());
      expect(result.data.capacity.effectiveOperationalCapacity).toEqual({
        status: 'UNAVAILABLE',
        reason: 'DEPENDENCY_UNAVAILABLE',
        unit: 'minutes',
      });
      expect(result.sections.capacity).toEqual({ available: false, reason: 'DEPENDENCY_UNAVAILABLE' });
      expect(result.sections.staffAvailability).toEqual({ available: false, reason: 'DEPENDENCY_UNAVAILABLE' });
      expect(result.data.staffAvailability).toBeNull();
      expect(result.data.items[0]).toMatchObject({
        datedAvailabilityConfirmation: { status: 'UNAVAILABLE', reason: 'DEPENDENCY_UNAVAILABLE' },
        members: [
          expect.objectContaining({ dayAvailability: { status: 'UNKNOWN' } }),
          expect.objectContaining({ dayAvailability: { status: 'UNKNOWN' } }),
        ],
      });
    });

    it('marks capacity not supported for a vendor without V2 pools', async () => {
      const result = await new ManagerPlanningService(client, () => new Date(sourceAsOf), availabilityClient({
        getVendorCapacityReadiness: jest.fn(async () => ({ ...readiness, status: 'notConfigured' as const, reasonCodes: ['noPools'], pools: [] })),
      })).get(actor, query());
      expect(result.data.capacity.effectiveOperationalCapacity).toEqual({
        status: 'UNAVAILABLE',
        reason: 'NOT_SUPPORTED',
        readinessStatus: 'notConfigured',
        unit: 'minutes',
      });
    });

    it('keeps minute workloads null when Booking only sends legacy units', async () => {
      const legacy: PartnerInternalClient = {
        ...client,
        readBooking: jest.fn(async () => ({ ...planning, capacityWorkload: { assignedCapacityUnits: 3 } })),
      };
      const result = await new ManagerPlanningService(legacy, () => new Date(sourceAsOf), availabilityClient()).get(actor, query());
      expect(result.data.capacity.effectiveOperationalCapacity).toMatchObject({
        status: 'AVAILABLE',
        sellableMinutes: 480,
        scheduledWorkloadMinutes: null,
        assignedWorkloadMinutes: null,
      });
    });

    it('confirms a crew only when every active member declared available', async () => {
      const allAvailable = {
        ...staffAvailability,
        days: [{
          ...staffAvailability.days[0],
          staff: staffAvailability.days[0].staff.map((entry) => ({ ...entry, status: 'available' as const, reason: undefined })),
        }],
      };
      const result = await new ManagerPlanningService(client, () => new Date(sourceAsOf), availabilityClient({
        getVendorStaffAvailability: jest.fn(async () => allAvailable),
      })).get(actor, query());
      expect(result.data.items[0]).toMatchObject({ datedAvailabilityConfirmation: { confirmed: true, available: 2 } });
    });

    it('does not read staff availability when Booking refuses the caller', async () => {
      const availability = availabilityClient();
      const refusing: PartnerInternalClient = {
        ...client,
        readBooking: jest.fn(async () => { throw Object.assign(new Error('Forbidden'), { statusCode: 403 }); }),
      };
      await expect(new ManagerPlanningService(refusing, () => new Date(sourceAsOf), availability).get(actor, query()))
        .rejects.toThrow('Forbidden');
      expect(availability.getVendorStaffAvailability).not.toHaveBeenCalled();
      expect(availability.getVendorCapacityReadiness).not.toHaveBeenCalled();
    });

    it('reads staff availability only on the availability tab and scopes readiness to the community', async () => {
      const availability = availabilityClient();
      await new ManagerPlanningService(client, () => new Date(sourceAsOf), availability).get(
        actor,
        parseManagerPlanningQuery({ date: '2026-11-14', tab: 'unassigned', communityId: 'community-1' }, new Date(sourceAsOf)),
      );
      expect(availability.getVendorStaffAvailability).not.toHaveBeenCalled();
      expect(availability.getVendorCapacityReadiness).toHaveBeenCalledWith({
        vendorId: 'vendor-1',
        fromDate: '2026-11-14',
        toDate: '2026-11-14',
        communityId: 'community-1',
      });
    });
  });
});
