import { EntityIdGenerator } from '@api-hub/utils';
import { APPLICATION_ROLE } from '@api-hub/authentication-core';
import crypto from 'crypto';

import { initializeApplicationRoleForNewIdentity } from '../auth/application-role-assignment';
import {
  IdentityRepository,
  identityRepositoryInstance,
} from '../repositories/identity.repository';
import { User, Profile, UserType } from '../types/repository.types';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}

export type CreateIdentityInput = {
  email?: string;
  phoneNumber?: string;
  password?: string;
  firstName?: string;
  lastName?: string;
  emailVerified?: boolean;
  phoneVerified?: boolean;
  identityId?: string;
  cognitoUsername?: string;
  userType?: UserType;
  /**
   * Server-only. True only after phone OTP verification of a challenge whose
   * stored userType is VENDOR. Never read from a request body.
   */
  vendorRegistration?: boolean;
};

export class RegistrationService {

  constructor(
    private readonly repository: IdentityRepository = identityRepositoryInstance,
  ) {}

  /**
   * Shared identity persistence used by email/password registration and OTP verify.
   * User.email, User.username, and User.passwordHash are required by the existing
   * model, so OTP-created identities store empty email/phone when absent, use the
   * verified destination as username, and persist an unusable random password hash
   * (not a known password) so password login cannot succeed.
   */
  async createIdentity(input: CreateIdentityInput): Promise<User> {
    const email = input.email?.trim() ?? '';
    const phoneNumber = input.phoneNumber?.trim() ?? '';
    const username = email || phoneNumber;
    const userId = EntityIdGenerator.UserId();
    const passwordHash = input.password
      ? hashPassword(input.password)
      : hashPassword(crypto.randomBytes(32).toString('hex'));

    const newUser: User = {
      userId,
      email,
      username,
      phoneNumber,
      passwordHash,
      status: 'ACTIVE',
      emailVerified: Boolean(input.emailVerified),
      phoneVerified: Boolean(input.phoneVerified),
      version: 1,
      // Keep the META item and USER#/ROLE# mapping aligned.  The latter feeds
      // Cognito's pre-token trigger; the former is used by existing user-table
      // readers.  `vendorRegistration` is server-derived by OTP verification.
      roleId: input.vendorRegistration
        ? APPLICATION_ROLE.VENDOR
        : 'user',
      identityId: input.identityId,
      cognitoUsername: input.cognitoUsername,
      userType: input.userType ?? 'CUSTOMER',
    };

    const newProfile: Profile = {
      userId,
      firstName: input.firstName ?? '',
      lastName: input.lastName ?? '',
      identityId: input.identityId,
      userType: input.userType ?? 'CUSTOMER',
      // PROFILE is created only by the verified OTP path when identityId is
      // present.  This makes PENDING a durable stream/replay marker and keeps
      // password-only legacy registrations backward compatible.
      // Server-provisioned vendor accounts must also produce the same durable
      // Identity.Registered/User.Provisioned linkage workflow. Verification
      // state remains false until OTP/email verification actually occurs.
      ...(input.identityId
        ? { userProvisioning: { status: 'PENDING' as const, requestedAt: new Date().toISOString() } }
        : {}),
    };

    await this.repository.createUser(newUser, newProfile);
    // userType stays classification. vendorRegistration is the server-derived
    // signal for the vendor creation flow, and only the phone OTP path sets it.
    await initializeApplicationRoleForNewIdentity(this.repository, {
      userId: newUser.userId,
      userType: newUser.userType,
      vendorRegistration: input.vendorRegistration === true,
    });
    return newUser;
  }
}
