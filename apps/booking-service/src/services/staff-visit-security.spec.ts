import { ConditionalWriteConflictError, LambdaRequest } from '@api-hub/utils';

import { SchedulingCrew } from '../domain/crew-assignment';
import { BookingError } from '../errors';
import { OperationalAccess, OperationalAccessGateway } from '../integrations/vendor.client';
import { SchedulingCrewGateway } from '../integrations/scheduling-crews.client';
import { CustomerPlansRepository } from '../repositories/customer-plans.repository';
import { EvidenceStorage } from '../storage/evidence-storage';
import { CustomerPlanRecord } from '../types/customer-plan.types';
import { PackageVisitRecord } from '../types/package-visit.types';
import { PackageVisitsService } from './package-visits.service';
import { StaffVisitActionsService } from './staff-visit-actions.service';
import { VisitCompletionService } from './visit-completion.service';

const NOW = new Date('2026-10-29T10:00:00.000Z');
const CHECKLIST = [{ itemId: 'wash', label: 'Exterior washed', done: true }];

function crew(overrides: Partial<SchedulingCrew> = {}): SchedulingCrew {
  return {
    crewId: 'crew-1',
    vendorId: 'vendor-1',
    name: 'Crew Alpha',
    vanLabel: 'Van 01',
    status: 'ACTIVE',
    staff: [
      { staffId: 'staff-1', status: 'ACTIVE', name: 'Arun' },
      { staffId: 'staff-2', status: 'ACTIVE', name: 'Rahul' },
    ],
    ...overrides,
  };
}

function visit(overrides: Partial<PackageVisitRecord> = {}): PackageVisitRecord {
  return {
    visitId: 'visit-1',
    planId: 'plan-1',
    customerId: 'customer-1',
    vendorId: 'vendor-1',
    serviceId: 'exterior',
    serviceName: 'Exterior Wash',
    sequence: 1,
    ordinal: 1,
    status: 'SCHEDULED',
    durationMinutes: 30,
    serviceDate: '2026-10-29',
    scheduleStartDate: '2026-10-29',
    scheduleEndDate: '2026-10-29',
    visitWindowSnapshot: { visitWindowId: 'morning', startTime: '06:00', endTime: '09:00', timezone: 'Asia/Kolkata' },
    scheduleHistory: [],
    crewAssignment: { crewId: 'crew-1', assignedAt: '2026-10-28T00:00:00.000Z', assignedBy: 'owner-1' },
    assignmentStatus: 'ASSIGNED',
    entitlementConsumed: false,
    version: 3,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-28T00:00:00.000Z',
    capacityEngine: 'v2',
    entitlementStatus: 'paid',
    allocatedCrewId: 'crew-1',
    ...overrides,
  };
}

const PLAN = {
  planId: 'plan-1',
  vendorId: 'vendor-1',
  customerId: 'customer-1',
  status: 'ACTIVE',
  paymentStatus: 'PAID',
  location: { communityId: 'community-1', parkingBay: 'B-1' },
  version: 1,
} as unknown as CustomerPlanRecord;

function staffRequest(input: {
  userId?: string;
  visitId?: string;
  body?: unknown;
  headers?: Record<string, string>;
  roles?: string[];
} = {}): LambdaRequest {
  return {
    pathParameters: { visitId: input.visitId ?? 'visit-1' },
    params: {},
    body: input.body,
    event: { headers: input.headers ?? {} },
    context: {
      authContext: { userId: input.userId ?? 'user-1', roles: input.roles ?? [], permissions: [], claims: {} },
    },
  } as unknown as LambdaRequest;
}

describe('staff visit authorization (G-01)', () => {
  let stored: PackageVisitRecord;
  let access: Record<string, OperationalAccess>;
  let roster: SchedulingCrew[];
  let plans: {
    getVisitById: jest.Mock;
    getPlan: jest.Mock;
    saveVisit: jest.Mock;
    saveVisitAssignmentWithHistory: jest.Mock;
    savePlan: jest.Mock;
    listVisits: jest.Mock;
    completeVisitAndUpdatePlan: jest.Mock;
  };
  let vendors: OperationalAccessGateway & { getOperationalAccess: jest.Mock };
  let crews: SchedulingCrewGateway & { listCrews: jest.Mock };
  let storage: jest.Mocked<EvidenceStorage>;
  let service: {
    start: (request: LambdaRequest) => Promise<unknown>;
    complete: (request: LambdaRequest) => Promise<unknown>;
    miss: (request: LambdaRequest) => Promise<unknown>;
  };

  beforeEach(() => {
    stored = visit();
    access = {
      'user-1': { role: 'staff', vendorId: 'vendor-1', staffId: 'staff-1', active: true },
      'user-other-vendor': { role: 'staff', vendorId: 'vendor-2', staffId: 'staff-9', active: true },
      'user-other-crew': { role: 'staff', vendorId: 'vendor-1', staffId: 'staff-3', active: true },
      'user-inactive': { role: 'staff', vendorId: 'vendor-1', staffId: 'staff-1', active: false },
      'user-owner': { role: 'owner', vendorId: 'vendor-1', active: true },
      'user-customer': { role: 'none', active: false },
    };
    roster = [
      crew(),
      crew({ crewId: 'crew-2', staff: [{ staffId: 'staff-3', status: 'ACTIVE' }, { staffId: 'staff-4', status: 'ACTIVE' }] }),
    ];
    plans = {
      getVisitById: jest.fn(async () => stored),
      getPlan: jest.fn(async () => PLAN),
      saveVisit: jest.fn(async (next: PackageVisitRecord) => next),
      saveVisitAssignmentWithHistory: jest.fn(async () => undefined),
      savePlan: jest.fn(async (next: CustomerPlanRecord) => next),
      listVisits: jest.fn(async () => [stored]),
      completeVisitAndUpdatePlan: jest.fn(async () => undefined),
    };
    vendors = { getOperationalAccess: jest.fn(async (userId: string) => access[userId] ?? { role: 'none', active: false }) };
    crews = { listCrews: jest.fn(async () => roster) };
    storage = {
      isConfigured: jest.fn().mockReturnValue(true),
      headObject: jest.fn().mockResolvedValue(true),
      createUploadUrl: jest.fn().mockResolvedValue({ uploadUrl: 'https://signed', objectKey: 'k', expiresAt: NOW.toISOString() }),
      createReadUrl: jest.fn(),
    } as unknown as jest.Mocked<EvidenceStorage>;
    const visits = new PackageVisitsService(
      plans as unknown as CustomerPlansRepository,
      {} as never,
      {} as never,
      { listBlockingVisitIssues: jest.fn().mockResolvedValue([]) },
      () => storage,
      {} as never,
      crews,
      () => vendors,
    );
    const deps = { vendors, crews, plans: plans as unknown as CustomerPlansRepository };
    service = new StaffVisitActionsService(deps, visits, () => NOW);
  });

  function expectNoWrites(): void {
    expect(plans.saveVisit).not.toHaveBeenCalled();
    expect(plans.completeVisitAndUpdatePlan).not.toHaveBeenCalled();
    expect(plans.savePlan).not.toHaveBeenCalled();
  }

  it('lets an active member of the assigned crew start the visit and records the staff id', async () => {
    const result = await service.start(staffRequest());
    expect(result).toMatchObject({ visitId: 'visit-1', status: 'IN_PROGRESS', idempotent: false });
    expect(plans.saveVisit).toHaveBeenCalledWith(expect.objectContaining({ startedBy: 'staff-1', status: 'IN_PROGRESS' }), 3);
  });

  it.each([
    ['staff from another vendor', 'user-other-vendor', 404, 'VISIT_NOT_FOUND'],
    ['staff of the same vendor on another crew', 'user-other-crew', 403, 'CREW_MEMBERSHIP_REQUIRED'],
    ['an inactive staff membership', 'user-inactive', 403, 'STAFF_ACCESS_REQUIRED'],
    ['a customer', 'user-customer', 403, 'STAFF_ACCESS_REQUIRED'],
    ['a vendor manager without staff membership', 'user-owner', 403, 'STAFF_ACCESS_REQUIRED'],
  ])('denies %s on start and complete without writing', async (_case, userId, statusCode, code) => {
    await expect(service.start(staffRequest({ userId }))).rejects.toMatchObject({ statusCode, code });
    stored = visit({ status: 'IN_PROGRESS' });
    await expect(service.complete(staffRequest({ userId, body: { checklist: CHECKLIST }, headers: { 'Idempotency-Key': 'k1' } })))
      .rejects.toMatchObject({ statusCode, code });
    expectNoWrites();
  });

  it('marks a visit missed only after its window ends, and only for its crew', async () => {
    await expect(service.miss(staffRequest({ userId: 'user-other-crew' }))).rejects.toMatchObject({ statusCode: 403, code: 'CREW_MEMBERSHIP_REQUIRED' });
    stored = visit({ visitWindowSnapshot: { visitWindowId: 'evening', startTime: '17:00', endTime: '20:00', timezone: 'Asia/Kolkata' } });
    await expect(service.miss(staffRequest())).rejects.toMatchObject({ statusCode: 409, code: 'WINDOW_NOT_ELAPSED' });
    stored = visit({ visitWindowSnapshot: undefined });
    await expect(service.miss(staffRequest())).rejects.toMatchObject({ statusCode: 409, code: 'WINDOW_CLOCK_UNKNOWN' });
    expectNoWrites();
    stored = visit();
    await expect(service.miss(staffRequest())).resolves.toMatchObject({ status: 'MISSED', missedAt: NOW.toISOString(), entitlementConsumed: false, idempotent: false });
    expect(plans.saveVisit).toHaveBeenCalledWith(expect.objectContaining({ status: 'MISSED', missedBy: 'staff-1' }), 3);
    stored = visit({ status: 'MISSED', missedAt: NOW.toISOString() });
    await expect(service.miss(staffRequest())).resolves.toMatchObject({ idempotent: true });
  });

  it('refuses to complete without an Idempotency-Key', async () => {
    stored = visit({ status: 'IN_PROGRESS' });
    await expect(service.complete(staffRequest({ body: { checklist: CHECKLIST } }))).rejects.toThrow('Idempotency-Key');
    expectNoWrites();
  });

  it('denies a staff member removed from the assigned crew', async () => {
    roster = [crew({ staff: [{ staffId: 'staff-1', status: 'INACTIVE' }, { staffId: 'staff-2', status: 'ACTIVE' }] })];
    await expect(service.start(staffRequest())).rejects.toMatchObject({ statusCode: 403, code: 'CREW_MEMBERSHIP_REQUIRED' });
    roster = [crew({ staff: [{ staffId: 'staff-2', status: 'ACTIVE' }, { staffId: 'staff-5', status: 'ACTIVE' }] })];
    await expect(service.start(staffRequest())).rejects.toMatchObject({ statusCode: 403, code: 'CREW_MEMBERSHIP_REQUIRED' });
    expectNoWrites();
  });

  it('denies when the assigned crew is inactive', async () => {
    roster = [crew({ status: 'INACTIVE' })];
    await expect(service.start(staffRequest())).rejects.toMatchObject({ statusCode: 403, code: 'CREW_MEMBERSHIP_REQUIRED' });
    expectNoWrites();
  });

  it('does not let a spoofed body crewId, vendorId or staffId widen access', async () => {
    await expect(service.start(staffRequest({ userId: 'user-other-crew', body: { crewId: 'crew-1', vendorId: 'vendor-1', staffId: 'staff-1' } })))
      .rejects.toMatchObject({ statusCode: 403, code: 'CREW_MEMBERSHIP_REQUIRED' });
    await expect(service.start(staffRequest({ userId: 'user-other-crew', body: { crewId: 'crew-2' } })))
      .rejects.toMatchObject({ statusCode: 409, code: 'CREW_ASSIGNMENT_CHANGED' });
    await expect(service.start(staffRequest({ userId: 'user-other-vendor', body: { vendorId: 'vendor-1' } })))
      .rejects.toMatchObject({ statusCode: 404 });
    expectNoWrites();
  });

  it('refuses an unassigned visit', async () => {
    stored = visit({ crewAssignment: undefined, assignmentStatus: 'UNASSIGNED' });
    await expect(service.start(staffRequest())).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_UNASSIGNED' });
    expectNoWrites();
  });

  it('fails the write when the visit is reassigned between authorization and mutation', async () => {
    plans.saveVisit.mockRejectedValueOnce(new ConditionalWriteConflictError('version changed'));
    await expect(service.start(staffRequest())).rejects.toBeInstanceOf(ConditionalWriteConflictError);
    expect(plans.saveVisit).toHaveBeenCalledWith(expect.anything(), 3);
  });

  it('does not answer an idempotent replay to a caller who is no longer authorized', async () => {
    stored = visit({ status: 'COMPLETED', entitlementConsumed: true, completedBy: 'staff-1', completionEvidence: {
      checklist: CHECKLIST as never, evidenceKeys: [], submittedAt: NOW.toISOString(), submittedBy: { staffId: 'staff-1' },
    } });
    await expect(service.complete(staffRequest({ userId: 'user-other-crew', body: { checklist: CHECKLIST }, headers: { 'Idempotency-Key': 'k1' } })))
      .rejects.toMatchObject({ statusCode: 403 });
    stored = visit({ status: 'IN_PROGRESS', startedBy: 'staff-1' });
    await expect(service.start(staffRequest({ userId: 'user-other-vendor' }))).rejects.toMatchObject({ statusCode: 404 });
    expectNoWrites();
  });

  it('reports a Vendor Service outage as 502, not a denial and not an allow', async () => {
    vendors.getOperationalAccess.mockRejectedValueOnce(new BookingError('DEPENDENCY_UNAVAILABLE', 'down', 502, undefined, true));
    await expect(service.start(staffRequest())).rejects.toMatchObject({ statusCode: 502, code: 'DEPENDENCY_UNAVAILABLE' });
    crews.listCrews.mockRejectedValueOnce(new BookingError('DEPENDENCY_UNAVAILABLE', 'down', 502, undefined, true));
    await expect(service.start(staffRequest())).rejects.toMatchObject({ statusCode: 502 });
    expectNoWrites();
  });

  it('refuses unpaid renewal-reserved visits for start and complete (G-05)', async () => {
    stored = visit({ entitlementStatus: 'renewalReserved', billingCycle: 2 });
    await expect(service.start(staffRequest())).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_ENTITLEMENT_UNPAID' });
    stored = visit({ status: 'IN_PROGRESS', entitlementStatus: 'renewalReserved', billingCycle: 2 });
    await expect(service.complete(staffRequest({ body: { checklist: CHECKLIST }, headers: { 'Idempotency-Key': 'k1' } })))
      .rejects.toMatchObject({ statusCode: 409, code: 'VISIT_ENTITLEMENT_UNPAID' });
    expectNoWrites();
  });

  it('keeps legacy visits on their established rules', async () => {
    stored = visit({ capacityEngine: undefined, entitlementStatus: undefined, allocatedCrewId: undefined });
    await expect(service.start(staffRequest())).resolves.toMatchObject({ status: 'IN_PROGRESS' });
  });

  it('refuses delivery while an allocation transfer holds the visit', async () => {
    stored = visit({ pendingTransfer: { operationId: 'op-1', startedAt: NOW.toISOString() } });
    await expect(service.start(staffRequest())).rejects.toMatchObject({ statusCode: 409, code: 'TRANSFER_IN_PROGRESS' });
    expectNoWrites();
  });

  it('completes once and treats a duplicate completion as an idempotent replay', async () => {
    stored = visit({ status: 'IN_PROGRESS', startedBy: 'staff-1' });
    const first = await service.complete(staffRequest({ body: { checklist: CHECKLIST }, headers: { 'Idempotency-Key': 'k1' } }));
    expect(first).toMatchObject({ status: 'COMPLETED', entitlementConsumed: true, idempotent: false });
    const written = plans.completeVisitAndUpdatePlan.mock.calls[0][0].visit as PackageVisitRecord;
    expect(written.completedBy).toBe('staff-1');
    stored = written;
    const replay = await service.complete(staffRequest({ body: { checklist: CHECKLIST }, headers: { 'Idempotency-Key': 'k1' } }));
    expect(replay).toMatchObject({ status: 'COMPLETED', idempotent: true });
    expect(plans.completeVisitAndUpdatePlan).toHaveBeenCalledTimes(1);
  });

  describe('shared team queue', () => {
    const roles = () => { access['user-2'] = { role: 'staff', vendorId: 'vendor-1', staffId: 'staff-2', active: true }; };
    beforeEach(roles);
    const persist = () => {
      plans.saveVisit.mockImplementation(async (next: PackageVisitRecord) => { stored = next; return next; });
      plans.saveVisitAssignmentWithHistory.mockImplementation(async ({ next }: { next: PackageVisitRecord }) => { stored = next; });
    };

    it('does not answer a colleague of the worker as if they had started the visit', async () => {
      stored = visit({ status: 'IN_PROGRESS', startedBy: 'staff-1', startedAt: NOW.toISOString() });
      await expect(service.start(staffRequest())).resolves.toMatchObject({ idempotent: true });
      await expect(service.start(staffRequest({ userId: 'user-2' }))).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_ALREADY_STARTED' });
      expectNoWrites();
    });

    it('lets a second worker join a two-person visit and refuses a third', async () => {
      persist();
      access['user-3'] = { role: 'staff', vendorId: 'vendor-1', staffId: 'staff-5', active: true };
      roster = [crew({ staff: ['staff-1', 'staff-2', 'staff-5'].map((staffId) => ({ staffId, status: 'ACTIVE' })) })];
      stored = visit({ requiredWorkers: 2 });
      await service.start(staffRequest());
      await expect(service.start(staffRequest({ userId: 'user-2' }))).resolves.toMatchObject({ status: 'IN_PROGRESS', idempotent: false });
      expect(plans.saveVisitAssignmentWithHistory).toHaveBeenCalledWith(expect.objectContaining({ history: expect.objectContaining({ event: 'JOINED', by: 'staff-2' }) }));
      expect(stored).toMatchObject({ startedBy: 'staff-1', claims: [{ staffId: 'staff-1' }, { staffId: 'staff-2' }] });
      await expect(service.start(staffRequest({ userId: 'user-3' }))).rejects.toMatchObject({ code: 'VISIT_ALREADY_STARTED' });
    });

    it('ignores a place that lapsed or whose holder left the crew', async () => {
      const claimedAt = '2026-10-29T07:00:00.000Z';
      stored = visit({ claims: [{ staffId: 'staff-1', claimedAt, expiresAt: '2026-10-29T09:00:00.000Z' }] });
      await expect(service.start(staffRequest({ userId: 'user-2' }))).resolves.toMatchObject({ status: 'IN_PROGRESS' });
      stored = visit({ claims: [{ staffId: 'staff-gone', claimedAt, expiresAt: '2026-10-29T11:00:00.000Z' }] });
      await expect(service.start(staffRequest({ userId: 'user-2' }))).resolves.toMatchObject({ status: 'IN_PROGRESS' });
    });
  });

  describe('evidence upload authorization', () => {
    function uploadRequest(userId: string, vendorId = 'vendor-1', phase = 'AFTER'): LambdaRequest {
      return {
        pathParameters: { vendorId, visitId: 'visit-1' },
        params: {},
        body: { contentType: 'image/jpeg', phase },
        event: { headers: { 'Idempotency-Key': 'u1' } },
        context: { authContext: { userId, roles: [], permissions: [], claims: {} } },
      } as unknown as LambdaRequest;
    }

    let uploads: VisitCompletionService;
    beforeEach(() => {
      uploads = new VisitCompletionService(
        plans as unknown as CustomerPlansRepository,
        { listBlockingVisitIssues: jest.fn().mockResolvedValue([]) },
        vendors,
        crews,
        () => storage,
        () => NOW,
      );
    });

    it('issues a key only to the assigned crew', async () => {
      stored = visit({ status: 'IN_PROGRESS' });
      await expect(uploads.evidenceUploadUrl(uploadRequest('user-1'))).resolves.toMatchObject({ uploadUrl: 'https://signed' });
      await expect(uploads.evidenceUploadUrl(uploadRequest('user-other-crew'))).rejects.toMatchObject({ statusCode: 403 });
      await expect(uploads.evidenceUploadUrl(uploadRequest('user-other-vendor'))).rejects.toMatchObject({ statusCode: 403 });
      await expect(uploads.evidenceUploadUrl(uploadRequest('user-other-vendor', 'vendor-2'))).rejects.toMatchObject({ statusCode: 403 });
    });

    it('issues MISSED keys only for a scheduled visit', async () => {
      stored = visit();
      const issued = await uploads.evidenceUploadUrl(uploadRequest('user-1', 'vendor-1', 'MISSED'));
      expect(storage.createUploadUrl).toHaveBeenCalledWith(expect.objectContaining({
        objectKey: expect.stringMatching(/^visit-evidence\/vendor-1\/visit-1\/MISSED-FRONT-/),
      }));
      expect(issued.phase).toBe('MISSED');
      stored = visit({ status: 'IN_PROGRESS' });
      await expect(uploads.evidenceUploadUrl(uploadRequest('user-1', 'vendor-1', 'MISSED'))).rejects.toMatchObject({ statusCode: 409 });
    });

    describe('reading the photos back', () => {
      const finished = () => visit({
        status: 'COMPLETED',
        validationStatus: 'PENDING_REVIEW',
        completionEvidence: {
          checklist: CHECKLIST,
          evidenceKeys: [
            'visit-evidence/vendor-1/visit-1/BEFORE-FRONT-a.jpg',
            'visit-evidence/vendor-1/visit-1/AFTER-REAR-b.jpg',
            'visit-evidence/vendor-1/visit-1/AFTER-REAR-c.pdf',
          ],
          submittedAt: NOW.toISOString(),
          submittedBy: { staffId: 'staff-1' },
        },
      });

      beforeEach(() => {
        (storage.createReadUrl as jest.Mock).mockImplementation(async ({ objectKey }: { objectKey: string }) => ({
          url: `https://signed/${objectKey}`, expiresAt: NOW.toISOString(),
        }));
      });

      it('shows the owner and the assigned crew every photo before the review is done', async () => {
        stored = finished();
        for (const user of ['user-owner', 'user-1']) {
          const result = await uploads.evidencePhotos(uploadRequest(user));
          expect(result).toMatchObject({
            visitId: 'visit-1',
            validationStatus: 'PENDING_REVIEW',
            photos: [
              { photoId: 'BEFORE-FRONT-a.jpg', angle: 'FRONT', phase: 'BEFORE' },
              { photoId: 'AFTER-REAR-b.jpg', angle: 'REAR', phase: 'AFTER' },
            ],
          });
        }
      });

      it('refuses other crews, other vendors and customers', async () => {
        stored = finished();
        await expect(uploads.evidencePhotos(uploadRequest('user-other-crew'))).rejects.toMatchObject({ statusCode: 403 });
        await expect(uploads.evidencePhotos(uploadRequest('user-other-vendor'))).rejects.toMatchObject({ statusCode: 403 });
        await expect(uploads.evidencePhotos(uploadRequest('user-other-vendor', 'vendor-2'))).rejects.toMatchObject({ statusCode: 403 });
        // Another business's owner cannot tell whether the visit exists.
        access['user-owner-2'] = { ...access['user-owner'], vendorId: 'vendor-2' };
        await expect(uploads.evidencePhotos(uploadRequest('user-owner-2', 'vendor-2'))).rejects.toMatchObject({ statusCode: 404 });
        await expect(uploads.evidencePhotos(uploadRequest('user-customer'))).rejects.toMatchObject({ statusCode: 403 });
        expect(storage.createReadUrl).not.toHaveBeenCalled();
      });

      it('returns an empty list, not an error, when nothing was uploaded', async () => {
        stored = visit({ status: 'IN_PROGRESS' });
        await expect(uploads.evidencePhotos(uploadRequest('user-owner'))).resolves.toEqual({
          visitId: 'visit-1', validationStatus: null, photos: [],
        });
      });
    });
  });
});
