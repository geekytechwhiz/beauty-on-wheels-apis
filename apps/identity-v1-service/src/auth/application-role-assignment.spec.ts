import { APPLICATION_ROLE } from '@api-hub/authentication-core';

import { applyApplicationRoles } from './pre-token-generation';
import {
  backfillApplicationRoles,
  decideAdminRoleChange,
  planApplicationRoleBackfill,
  prepareApplicationRolesForToken,
  initializeApplicationRoleForNewIdentity,
  type ApplicationRoleRepository,
} from './application-role-assignment';

function memoryRepository(
  users: Array<{ userId: string; roleId?: string }>,
): ApplicationRoleRepository & {
  listUserMetaPage: NonNullable<ApplicationRoleRepository['listUserMetaPage']>;
  mappings: Map<string, Set<string>>;
} {
  const mappings = new Map<string, Set<string>>();
  return {
    mappings,
    async getUserRoles(userId: string) {
      return [...(mappings.get(userId) ?? [])];
    },
    async ensureUserRoleMapping(userId: string, roleId: string) {
      const current = mappings.get(userId) ?? new Set<string>();
      if (current.has(roleId)) {
        return 'exists';
      }
      current.add(roleId);
      mappings.set(userId, current);
      return 'created';
    },
    async deleteUserRoleMapping(userId: string, roleId: string) {
      const current = mappings.get(userId);
      if (!current?.has(roleId)) {
        return 'missing';
      }
      current.delete(roleId);
      return 'deleted';
    },
    async listUserMetaPage() {
      return { users };
    },
  };
}

describe('planApplicationRoleBackfill', () => {
  it('assigns CUSTOMER when the user has no application role', () => {
    expect(
      planApplicationRoleBackfill({
        mappedRoleIds: ['user'],
        profileRoleId: 'user',
      }),
    ).toEqual({ assignCustomer: true, preserve: [] });
  });

  it('does not assign CUSTOMER again when the mapping exists', () => {
    expect(
      planApplicationRoleBackfill({
        mappedRoleIds: ['CUSTOMER'],
        profileRoleId: 'user',
      }),
    ).toEqual({ assignCustomer: false, preserve: [] });
  });

  it('does not assign CUSTOMER over a registrant mapping', () => {
    expect(
      planApplicationRoleBackfill({
        mappedRoleIds: ['REGISTRANT'],
        profileRoleId: 'user',
      }),
    ).toEqual({ assignCustomer: false, preserve: [] });
  });

  it('does not overwrite VENDOR or ADMIN', () => {
    expect(
      planApplicationRoleBackfill({
        mappedRoleIds: [],
        profileRoleId: 'ADMIN',
      }),
    ).toEqual({ assignCustomer: false, preserve: ['ADMIN'] });
    expect(
      planApplicationRoleBackfill({
        mappedRoleIds: ['VENDOR'],
        profileRoleId: 'user',
      }),
    ).toEqual({ assignCustomer: false, preserve: [] });
  });
});

describe('application role token flow', () => {
  it.each(['VENDOR', 'ADMIN', 'CUSTOMER'] as const)(
    'initializes CUSTOMER when vendor creation was not granted for userType %s',
    async (userType) => {
      const repository = memoryRepository([]);
      await initializeApplicationRoleForNewIdentity(repository, {
        userId: 'u-new',
        userType,
      });
      expect(repository.mappings.get('u-new')).toEqual(new Set(['CUSTOMER']));
    },
  );

  it('maps VENDOR when the server sets vendor registration', async () => {
    const repository = memoryRepository([]);
    await initializeApplicationRoleForNewIdentity(repository, {
      userId: 'u-new',
      userType: 'VENDOR',
      vendorRegistration: true,
    });
    expect(repository.mappings.get('u-new')).toEqual(new Set(['VENDOR']));
  });

  it('creates a CUSTOMER mapping for a new registration and puts it on the access token', async () => {
    const repository = memoryRepository([]);
    await prepareApplicationRolesForToken(repository, {
      userId: 'u-new',
      roleId: 'user',
    });
    expect(repository.mappings.get('u-new')).toEqual(new Set(['CUSTOMER']));

    const token = await applyApplicationRoles(
      {
        version: '2',
        triggerSource: 'TokenGeneration_Authentication',
        request: {
          userAttributes: { sub: 'cognito-sub-1' },
          scopes: ['aws.cognito.signin.user.admin'],
        },
      },
      async () => [...(repository.mappings.get('u-new') ?? [])],
    );

    expect(token.response).toEqual({
      claimsAndScopeOverrideDetails: {
        accessTokenGeneration: {
          claimsToAddOrOverride: { roles: ['CUSTOMER'] },
        },
      },
    });
    expect(JSON.stringify(token.response)).not.toContain('aws.cognito.signin.user.admin');
    expect(JSON.stringify(token.response)).not.toContain('user');
  });

  it('puts the latest roles on a refreshed access token', async () => {
    const repository = memoryRepository([]);
    repository.mappings.set('u-1', new Set(['CUSTOMER', 'VENDOR']));
    const token = await applyApplicationRoles(
      {
        version: '2',
        triggerSource: 'TokenGeneration_RefreshTokens',
        request: { userAttributes: { sub: 'cognito-sub-1' }, scopes: ['openid'] },
      },
      async () => [...(repository.mappings.get('u-1') ?? [])],
    );
    expect(token.response).toEqual({
      claimsAndScopeOverrideDetails: {
        accessTokenGeneration: {
          claimsToAddOrOverride: { roles: ['CUSTOMER', 'VENDOR'] },
        },
      },
    });
  });
});

describe('decideAdminRoleChange', () => {
  it('allows an ADMIN caller to assign ADMIN', () => {
    expect(
      decideAdminRoleChange({
        callerRoles: ['CUSTOMER', 'ADMIN'],
        requestedRole: 'ADMIN',
      }),
    ).toEqual({ ok: true, role: 'ADMIN' });
  });

  it('rejects a caller that does not already have ADMIN', () => {
    expect(
      decideAdminRoleChange({
        callerRoles: ['CUSTOMER', 'VENDOR'],
        requestedRole: 'ADMIN',
      }),
    ).toEqual({ ok: false, reason: 'forbidden' });
    expect(
      decideAdminRoleChange({
        callerRoles: ['REGISTRANT'],
        requestedRole: 'ADMIN',
      }),
    ).toEqual({ ok: false, reason: 'forbidden' });
    expect(
      decideAdminRoleChange({
        callerRoles: ['REGISTRANT'],
        requestedRole: 'VENDOR',
      }),
    ).toEqual({ ok: false, reason: 'forbidden' });
  });

  it('rejects REGISTRANT, VENDOR, and CUSTOMER assignment through the admin operation', () => {
    expect(
      decideAdminRoleChange({
        callerRoles: ['ADMIN'],
        requestedRole: 'REGISTRANT',
      }),
    ).toEqual({ ok: false, reason: 'unsupported_role' });
    expect(
      decideAdminRoleChange({
        callerRoles: ['ADMIN'],
        requestedRole: 'VENDOR',
      }),
    ).toEqual({ ok: false, reason: 'unsupported_role' });
    expect(
      decideAdminRoleChange({
        callerRoles: ['ADMIN'],
        requestedRole: 'CUSTOMER',
      }),
    ).toEqual({ ok: false, reason: 'unsupported_role' });
  });
});

describe('backfillApplicationRoles', () => {
  it('assigns CUSTOMER once and leaves VENDOR and ADMIN in place', async () => {
    const repository = memoryRepository([
      { userId: 'legacy', roleId: 'user' },
      { userId: 'vendor', roleId: 'VENDOR' },
      { userId: 'admin', roleId: 'admin' },
      { userId: 'already', roleId: 'user' },
    ]);
    repository.mappings.set('already', new Set([APPLICATION_ROLE.CUSTOMER]));
    repository.mappings.set('vendor', new Set([APPLICATION_ROLE.VENDOR]));

    const first = await backfillApplicationRoles(repository);
    const second = await backfillApplicationRoles(repository);

    expect(first).toEqual({
      scanned: 4,
      assignedCustomer: 1,
      preserved: 1,
      unchanged: 2,
    });
    expect(second).toEqual({
      scanned: 4,
      assignedCustomer: 0,
      preserved: 0,
      unchanged: 4,
    });
    expect([...(repository.mappings.get('legacy') ?? [])]).toEqual(['CUSTOMER']);
    expect([...(repository.mappings.get('vendor') ?? [])]).toEqual(['VENDOR']);
    expect([...(repository.mappings.get('admin') ?? [])]).toEqual(['ADMIN']);
    expect([...(repository.mappings.get('already') ?? [])]).toEqual(['CUSTOMER']);
  });
});
