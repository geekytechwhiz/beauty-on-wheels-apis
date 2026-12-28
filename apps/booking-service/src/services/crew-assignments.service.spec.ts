import { LambdaRequest } from '@api-hub/utils';

import { OperationalAccessGateway } from '../integrations/vendor.client';
import { CustomerPlansRepository } from '../repositories/customer-plans.repository';
import { PackageVisitRecord } from '../types/package-visit.types';
import { CrewAssignmentsService } from './crew-assignments.service';

function visit(overrides: Partial<PackageVisitRecord> = {}): PackageVisitRecord {
  return {
    visitId: 'visit-1',
    planId: 'plan-1',
    customerId: 'customer-1',
    vendorId: 'vendor-1',
    communityId: 'community-1',
    visitWindowId: 'night',
    visitWindowName: 'Night',
    serviceId: 'exterior',
    serviceName: 'Exterior Wash',
    sequence: 1,
    ordinal: 1,
    status: 'UNSCHEDULED',
    durationMinutes: 20,
    scheduleHistory: [],
    entitlementConsumed: false,
    version: 3,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    registrationNumber: 'KL07AB1234',
    ...overrides,
  };
}

function request(input: {
  method?: string;
  userId?: string;
  roles?: string[];
  vendorId?: string;
  visitId?: string;
  body?: unknown;
  query?: Record<string, string>;
  idempotencyKey?: string;
} = {}): LambdaRequest {
  return {
    pathParameters: {
      vendorId: input.vendorId ?? 'vendor-1',
      ...(input.visitId ? { visitId: input.visitId } : {}),
    },
    queryStringParameters: input.query ?? {},
    body: input.body,
    event: {
      headers: {
        'Idempotency-Key': input.idempotencyKey ?? 'idem-1',
      },
    },
    context: {
      authContext: {
        userId: input.userId ?? 'owner-1',
        roles: input.roles ?? [],
        permissions: [],
        claims: {},
      },
    },
  } as unknown as LambdaRequest;
}

describe('CrewAssignmentsService', () => {
  let plans: jest.Mocked<Pick<
    CustomerPlansRepository,
    | 'getVisitById'
    | 'saveVisitAssignmentWithHistory'
  >>;
  let vendors: jest.Mocked<OperationalAccessGateway>;
  let service: CrewAssignmentsService;

  beforeEach(() => {
    plans = {
      getVisitById: jest.fn().mockResolvedValue(visit()),
      saveVisitAssignmentWithHistory: jest.fn().mockResolvedValue(undefined),
    };
    vendors = {
      getOperationalAccess: jest.fn().mockResolvedValue({ role: 'owner', vendorId: 'vendor-1', active: true }),
    };
    service = new CrewAssignmentsService(
      plans as unknown as CustomerPlansRepository,
      vendors,
      () => new Date('2026-10-30T04:00:00.000Z'),
    );
  });

  it('rejects removing an assignment from another vendor\'s visit', async () => {
    plans.getVisitById.mockResolvedValue(visit({ vendorId: 'vendor-2' }));
    await expect(service.remove(request({ visitId: 'visit-1' }))).rejects.toMatchObject({ code: 'CROSS_VENDOR_VISIT' });
  });

  it('removes an assignment without clearing the range commitment', async () => {
    plans.getVisitById.mockResolvedValue(visit({
      status: 'SCHEDULED',
      scheduleStartDate: '2026-10-30',
      scheduleEndDate: '2026-11-02',
      crewAssignment: { crewId: 'crew-1', assignedAt: '2026-10-29T00:00:00.000Z', assignedBy: 'owner-1' },
    }));
    const result = await service.remove(request({ visitId: 'visit-1' }));
    expect(result.idempotent).toBe(false);
    const saved = plans.saveVisitAssignmentWithHistory.mock.calls[0][0].next;
    const history = plans.saveVisitAssignmentWithHistory.mock.calls[0][0].history;
    expect(saved.crewAssignment).toBeUndefined();
    expect(saved.assignmentStatus).toBe('UNASSIGNED');
    expect(saved.status).toBe('SCHEDULED');
    expect(saved.scheduleStartDate).toBe('2026-10-30');
    expect(history).toMatchObject({
      event: 'UNASSIGNED',
      from: expect.objectContaining({ status: 'ASSIGNED', crewId: 'crew-1' }),
      to: expect.objectContaining({ status: 'UNASSIGNED', crewId: null }),
    });

    plans.getVisitById.mockResolvedValue(visit({
      status: 'SCHEDULED',
      scheduleStartDate: '2026-10-30',
      scheduleEndDate: '2026-11-02',
    }));
    const replay = await service.remove(request({ visitId: 'visit-1' }));
    expect(replay.idempotent).toBe(true);
  });
});
