import { ForbiddenError, LambdaRequest, UnauthorizedError } from '@api-hub/utils';

import {
  assertCanManageSchedule,
  assertHoldOwnerOrManager,
  hasVendorRole,
  isAdminCaller,
  isScheduleManager,
} from './access';

function caller(userId: string | undefined, roles: string[]): LambdaRequest {
  return {
    context: {
      authContext: userId
        ? { identityId: `sub-${userId}`, userId, roles, permissions: [], claims: {} }
        : undefined,
      userContext: {},
    },
  } as unknown as LambdaRequest;
}

const schedule = { ownerUserId: 'owner-1' };

describe('availability access', () => {
  describe('roles', () => {
    it('does not treat customer as a vendor role', () => {
      expect(hasVendorRole(caller('cust-1', ['CUSTOMER']))).toBe(false);
      expect(hasVendorRole(caller('cust-1', ['customer']))).toBe(false);
    });

    it('accepts VENDOR and legacy vendor-owner aliases', () => {
      expect(hasVendorRole(caller('v-1', ['VENDOR']))).toBe(true);
      expect(hasVendorRole(caller('v-1', ['vendor-owner']))).toBe(true);
    });

    it('treats ROOT and ADMIN as platform admins', () => {
      expect(isAdminCaller(caller('a-1', ['ROOT']))).toBe(true);
      expect(isAdminCaller(caller('a-1', ['ADMIN']))).toBe(true);
      expect(isAdminCaller(caller('v-1', ['VENDOR']))).toBe(false);
    });
  });

  describe('assertCanManageSchedule', () => {
    it('allows the schedule owner with a vendor role', () => {
      expect(assertCanManageSchedule(caller('owner-1', ['VENDOR']), schedule)).toBe('owner-1');
    });

    it('allows a platform admin on any schedule, including a missing one', () => {
      expect(assertCanManageSchedule(caller('admin-1', ['ADMIN']), schedule)).toBe('admin-1');
      expect(assertCanManageSchedule(caller('root-1', ['ROOT']), null)).toBe('root-1');
    });

    it('rejects another vendor on an existing schedule', () => {
      expect(() => assertCanManageSchedule(caller('owner-2', ['VENDOR']), schedule)).toThrow(ForbiddenError);
    });

    it('rejects a customer even when the customer id matches the owner id', () => {
      expect(() => assertCanManageSchedule(caller('owner-1', ['CUSTOMER']), schedule)).toThrow(ForbiddenError);
      expect(() => assertCanManageSchedule(caller('cust-1', ['CUSTOMER']), null)).toThrow(ForbiddenError);
    });

    it('lets a vendor create a schedule that does not exist yet', () => {
      expect(assertCanManageSchedule(caller('owner-1', ['VENDOR']), null)).toBe('owner-1');
    });

    it('rejects unauthenticated callers', () => {
      expect(() => assertCanManageSchedule(caller(undefined, []), schedule)).toThrow(UnauthorizedError);
    });
  });

  describe('isScheduleManager', () => {
    it('is true only for the owning vendor or an admin', () => {
      expect(isScheduleManager(caller('owner-1', ['VENDOR']), schedule)).toBe(true);
      expect(isScheduleManager(caller('admin-1', ['ADMIN']), schedule)).toBe(true);
      expect(isScheduleManager(caller('admin-1', ['ADMIN']), null)).toBe(true);
      expect(isScheduleManager(caller('owner-2', ['VENDOR']), schedule)).toBe(false);
      expect(isScheduleManager(caller('owner-1', ['CUSTOMER']), schedule)).toBe(false);
      expect(isScheduleManager(caller('owner-1', ['VENDOR']), null)).toBe(false);
    });
  });

  describe('assertHoldOwnerOrManager', () => {
    const hold = { customerId: 'cust-1' };

    it('allows the hold customer and the schedule manager', () => {
      expect(() => assertHoldOwnerOrManager(caller('cust-1', ['CUSTOMER']), hold, schedule)).not.toThrow();
      expect(() => assertHoldOwnerOrManager(caller('owner-1', ['VENDOR']), hold, schedule)).not.toThrow();
      expect(() => assertHoldOwnerOrManager(caller('admin-1', ['ADMIN']), hold, null)).not.toThrow();
    });

    it('rejects another customer and another vendor', () => {
      expect(() => assertHoldOwnerOrManager(caller('cust-2', ['CUSTOMER']), hold, schedule)).toThrow(ForbiddenError);
      expect(() => assertHoldOwnerOrManager(caller('owner-2', ['VENDOR']), hold, schedule)).toThrow(ForbiddenError);
    });
  });
});
