import { BaseError } from '@api-hub/utils';

/**
 * Identity classification. Public self-registration is restricted to CUSTOMER
 * and VENDOR by the OTP schema; ADMIN is reserved for trusted administrative
 * provisioning and is never accepted from a public request.
 */
export type UserType = 'CUSTOMER' | 'VENDOR' | 'ADMIN';

export type UserProvisioningStatus = 'PENDING' | 'LINKED' | 'FAILED';

export interface UserProvisioning {
  status: UserProvisioningStatus;
  /** User Service application-person identifier; distinct from Identity's legacy userId. */
  userId?: string;
  requestedAt?: string;
  linkedAt?: string;
  lastErrorCode?: string;
}

export interface User {
  userId: string;
  email: string;
  username: string;
  phoneNumber: string;
  passwordHash: string;
  roleId?: string;
  status: string;
  emailVerified: boolean;
  phoneVerified: boolean;
  version: number;
  /** Cognito `sub`. Primary link between Cognito and the application user. */
  identityId?: string;
  cognitoUsername?: string;
  userType?: UserType;
  createdAt?: string;
  updatedAt?: string;
  vendorId?: string;
}

export interface Profile {
  userId: string;
  firstName: string;
  lastName: string;
  profileImageUrl?: string;
  language?: string;
  timezone?: string;
  email?: string;
  phoneNumber?: string;
  identityId?: string;
  userType?: UserType;
  userProvisioning?: UserProvisioning;
  createdAt?: string;
  updatedAt?: string;
}

/** GET /me response: User + Profile fields (no secrets or DynamoDB keys). */
export interface MeResponse {
  userId: string;
  identityId?: string;
  firstName: string;
  lastName: string;
  email?: string;
  phoneNumber?: string;
  username?: string;
  status?: string;
  roleId?: string;
  emailVerified?: boolean;
  phoneVerified?: boolean;
  /** Derived from the persisted identity record; never exposes a credential. */
  hasPassword: boolean;
  version?: number;
  profileImageUrl?: string;
  language?: string;
  timezone?: string;
  userType?: UserType;
  /**
   * Application roles from USER#/ROLE# mappings.
   * Codes: CUSTOMER, REGISTRANT, VENDOR, ADMIN. Empty when none are mapped.
   * Legacy roleId is not copied into this array. userType is not a role.
   */
  roles: Array<'CUSTOMER' | 'REGISTRANT' | 'VENDOR' | 'ADMIN'>;
  createdAt?: string;
  updatedAt?: string;
}

export interface Session {
  sessionId: string;
  userId: string;
  refreshTokenHash: string;
  device?: string;
  ipAddress?: string;
  status: string;
  expiresAt: string;
  ttl?: number;
  createdAt?: string;
  updatedAt?: string;
}

/** Public projection for GET /sessions; token hashes and exact IPs are never returned. */
export interface SessionResponse {
  sessionId: string;
  deviceName: string | null;
  platform: string | null;
  approxLocation: string | null;
  lastActiveAt: string | null;
  current: boolean;
  expiresAt: string;
}

export interface Otp {
  otpId: string;
  destination: string;
  purpose: string;
  referenceId: string;
  codeHash: string;
  attempts: number;
  verified: boolean;
  expiresAt: string;
  ttl?: number;
  otpCode?: string;
  /** The registration intent captured when the OTP was requested. */
  userType?: UserType;
  createdAt?: string;
  updatedAt?: string;
}

export interface Role {
  roleId: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface Permission {
  roleId: string;
  permissionId: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface LoginHistory {
  userId: string;
  timestamp: string;
  ipAddress?: string;
  userAgent?: string;
  status: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AuditLog {
  auditId: string;
  userId: string;
  action: string;
  details?: string;
  timestamp: string;
  createdAt?: string;
  updatedAt?: string;
}

export class UserAlreadyExistsException extends BaseError {
  constructor(message: string) {
    super(message, 409, 'USER_ALREADY_EXISTS');
    this.name = 'UserAlreadyExistsException';
  }
}

export class SessionNotFoundException extends BaseError {
  constructor(message: string) {
    super(message, 404, 'SESSION_NOT_FOUND');
    this.name = 'SessionNotFoundException';
  }
}

export class InvalidRefreshTokenException extends BaseError {
  constructor(message: string) {
    super(message, 401, 'INVALID_REFRESH_TOKEN');
    this.name = 'InvalidRefreshTokenException';
  }
}

export class RoleNotFoundException extends BaseError {
  constructor(message: string) {
    super(message, 404, 'ROLE_NOT_FOUND');
    this.name = 'RoleNotFoundException';
  }
}
