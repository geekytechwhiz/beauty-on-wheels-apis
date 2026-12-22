import { ForbiddenError, LambdaRequest, UnauthorizedError } from '@api-hub/utils';

import {
  assertScheduleWriter,
  assertHoldOwnerOrManager,
  hasVendorRole,
  isAdminCaller,
  isScheduleManager,
} from './access';
import { VendorMembershipUnavailableError, type VendorMembership } from './vendor-membership.client';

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

  describe('assertScheduleWriter', () => {
    const memberships = (membership: VendorMembership | Error) => ({
      resolve: jest.fn(async () => {
        if (membership instanceof Error) throw membership;
        return membership;
      }),
    });
    const owner = (vendorId: string, active = true): VendorMembership => ({ role: 'owner', vendorId, active });

    it('allows the schedule owner with a vendor role without consulting Vendor', async () => {
      const resolver = memberships(new Error('not called'));
      await expect(assertScheduleWriter(caller('owner-1', ['VENDOR']), 'vendor-1', schedule, resolver)).resolves.toBe('owner-1');
      expect(resolver.resolve).not.toHaveBeenCalled();
    });

    it('allows a platform admin on any schedule, including a missing one', async () => {
      await expect(assertScheduleWriter(caller('admin-1', ['ADMIN']), 'vendor-1', schedule, memberships(owner('x')))).resolves.toBe('admin-1');
      await expect(assertScheduleWriter(caller('root-1', ['ROOT']), 'vendor-1', null, memberships(owner('x')))).resolves.toBe('root-1');
    });

    it('rejects another vendor on an existing schedule', async () => {
      await expect(assertScheduleWriter(caller('owner-2', ['VENDOR']), 'vendor-1', schedule, memberships(owner('vendor-1')))).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('rejects a customer even when the customer id matches the owner id', async () => {
      await expect(assertScheduleWriter(caller('owner-1', ['CUSTOMER']), 'vendor-1', schedule, memberships(owner('vendor-1')))).rejects.toBeInstanceOf(ForbiddenError);
      await expect(assertScheduleWriter(caller('cust-1', ['CUSTOMER']), 'vendor-1', null, memberships(owner('vendor-1')))).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('P4-T04 lets the verified active owner create the first schedule', async () => {
      const resolver = memberships(owner('vendor-1'));
      await expect(assertScheduleWriter(caller('owner-1', ['VENDOR']), 'vendor-1', null, resolver)).resolves.toBe('owner-1');
      expect(resolver.resolve).toHaveBeenCalledWith('owner-1');
    });

    it('P4-T05 rejects a vendor creating the first schedule of another vendor', async () => {
      await expect(assertScheduleWriter(caller('owner-2', ['VENDOR']), 'vendor-1', null, memberships(owner('vendor-2')))).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('rejects staff, inactive owners and users without membership on a missing schedule', async () => {
      const request = caller('user-1', ['VENDOR']);
      await expect(assertScheduleWriter(request, 'vendor-1', null, memberships({ role: 'staff', vendorId: 'vendor-1', active: true }))).rejects.toBeInstanceOf(ForbiddenError);
      await expect(assertScheduleWriter(request, 'vendor-1', null, memberships(owner('vendor-1', false)))).rejects.toBeInstanceOf(ForbiddenError);
      await expect(assertScheduleWriter(request, 'vendor-1', null, memberships({ role: 'none', active: false }))).rejects.toBeInstanceOf(ForbiddenError);
    });

    it('fails closed when Vendor cannot confirm membership', async () => {
      await expect(
        assertScheduleWriter(caller('owner-1', ['VENDOR']), 'vendor-1', null, memberships(new VendorMembershipUnavailableError())),
      ).rejects.toMatchObject({ statusCode: 503 });
    });

    it('rejects unauthenticated callers', async () => {
      await expect(assertScheduleWriter(caller(undefined, []), 'vendor-1', schedule, memberships(owner('vendor-1')))).rejects.toBeInstanceOf(UnauthorizedError);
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
