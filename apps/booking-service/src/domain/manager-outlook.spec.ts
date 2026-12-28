import type { PackageVisitRecord } from '../types/package-visit.types';
import type { PlanExceptionRecord } from '../types/plan-schedule.types';
import { outlookDay, vendorException } from './manager-outlook';

const visit = (patch: Partial<PackageVisitRecord>) => ({
  visitId: 'v', capacityEngine: 'v2', entitlementStatus: 'paid', status: 'SCHEDULED', durationMinutes: 10, communityId: 'c-1', visitWindowId: 'morning',
  crewAssignment: { crewId: 'crew-1' }, ...patch,
}) as PackageVisitRecord;

describe('outlookDay', () => {
  it('groups open work by crew, community and window and keeps unpaid renewals apart', () => {
    const day = outlookDay('2027-01-05', [
      visit({}), visit({ status: 'IN_PROGRESS' }), visit({ entitlementStatus: 'renewalReserved' }),
      visit({ communityId: 'c-2', crewAssignment: { crewId: 'crew-2' } as PackageVisitRecord['crewAssignment'] }),
      visit({ crewAssignment: undefined }),
      visit({ status: 'COMPLETED' }), visit({ status: 'MISSED' }), visit({ status: 'CANCELLED' }),
    ]);
    expect(day).toMatchObject({ visits: 4, minutes: 40, paymentPendingVisits: 1, paymentPendingMinutes: 10, unassignedVisits: 1 });
    expect(day.groups.map((group) => [group.communityId, group.crewId, group.visits, group.paymentPendingVisits])).toEqual([
      ['c-1', undefined, 1, 0], ['c-1', 'crew-1', 2, 1], ['c-2', 'crew-2', 1, 0],
    ]);
  });
});

describe('vendorException', () => {
  const record = { planId: 'p', vendorId: 'v', kind: 'coverageMissing', status: 'open', code: 'X', message: 'm', occurrences: 3, openedAt: 'a', updatedAt: 'b' } as PlanExceptionRecord;
  it('shows operational problems and keeps refund questions with the platform', () => {
    expect(vendorException(record)).toEqual({ planId: 'p', kind: 'coverageMissing', code: 'X', message: 'm', openedAt: 'a', updatedAt: 'b' });
    expect(vendorException({ ...record, kind: 'cancellationReview' })).toBeNull();
  });
});
