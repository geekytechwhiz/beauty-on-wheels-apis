import { createLogger } from '@api-hub/observability';
import { BaseError } from '@api-hub/utils';
import { z } from 'zod';

import {
  SdkLambdaInvoker,
  type LambdaInvoker,
} from '../capacity-inventory/integrations/vendor-supply.client';

const logger = createLogger({ service: 'availability-vendor-membership-client', redactPII: true });

export const VENDOR_MEMBERSHIP_ROLE = {
  OWNER: 'owner',
  STAFF: 'staff',
  NONE: 'none',
} as const;

export type VendorMembershipRole = (typeof VENDOR_MEMBERSHIP_ROLE)[keyof typeof VENDOR_MEMBERSHIP_ROLE];

export interface VendorMembership {
  role: VendorMembershipRole;
  vendorId?: string;
  /** Present for staff memberships. */
  staffId?: string;
  active: boolean;
}

export interface VendorMembershipResolver {
  resolve(userId: string): Promise<VendorMembership>;
}

/** Vendor could not answer; the write is refused rather than trusted. */
export class VendorMembershipUnavailableError extends BaseError {
  constructor(message = 'Vendor membership could not be verified') {
    super(message, 503, 'VENDOR_MEMBERSHIP_UNAVAILABLE', undefined, { retryable: true });
    this.name = 'VendorMembershipUnavailableError';
  }
}

export class VendorMembershipMisconfiguredError extends BaseError {
  constructor(message: string) {
    super(message, 500, 'DEPENDENCY_MISCONFIGURED', undefined, { retryable: false });
    this.name = 'VendorMembershipMisconfiguredError';
  }
}

const ResponseSchema = z.union([
  z.object({
    data: z.object({
      role: z.enum([VENDOR_MEMBERSHIP_ROLE.OWNER, VENDOR_MEMBERSHIP_ROLE.STAFF, VENDOR_MEMBERSHIP_ROLE.NONE]),
      vendorId: z.string().min(1).optional(),
      staffId: z.string().min(1).optional(),
      active: z.boolean(),
    }).passthrough(),
  }),
  z.object({ error: z.object({ code: z.string(), message: z.string().optional(), statusCode: z.number().optional() }).passthrough() }),
]);

/**
 * Typed client for Vendor Service `getOperationalAccess` (IAM-invoked Lambda).
 * Availability never reads the Vendor table.
 */
export class LambdaVendorMembershipResolver implements VendorMembershipResolver {
  constructor(
    private readonly invoker: LambdaInvoker = new SdkLambdaInvoker(),
    private readonly functionName: string = process.env.VENDOR_OPERATIONAL_ACCESS_FUNCTION ?? '',
    private readonly timeoutMs: number = 3_000,
  ) {}

  async resolve(userId: string): Promise<VendorMembership> {
    if (!this.functionName.trim()) {
      throw new VendorMembershipMisconfiguredError('VENDOR_OPERATIONAL_ACCESS_FUNCTION is not configured');
    }
    let output: { functionError?: string; payload: string };
    try {
      output = await this.invoker.invoke(this.functionName, { userId }, this.timeoutMs);
    } catch (error) {
      const name = (error as { name?: string })?.name ?? '';
      if (name === 'ResourceNotFoundException' || name === 'AccessDeniedException') {
        throw new VendorMembershipMisconfiguredError(`Vendor operational access cannot be invoked (${name})`);
      }
      logger.warn({ event: 'vendor_membership_unavailable', error: error instanceof Error ? error.message : String(error) });
      throw new VendorMembershipUnavailableError();
    }
    if (output.functionError) throw new VendorMembershipUnavailableError();
    let parsed;
    try {
      parsed = ResponseSchema.safeParse(JSON.parse(output.payload || '{}'));
    } catch {
      throw new VendorMembershipUnavailableError();
    }
    if (!parsed.success || 'error' in parsed.data) throw new VendorMembershipUnavailableError();
    return parsed.data.data;
  }
}

let resolver: VendorMembershipResolver | undefined;

export function getVendorMembershipResolver(): VendorMembershipResolver {
  resolver ??= new LambdaVendorMembershipResolver();
  return resolver;
}

export function setVendorMembershipResolverForTests(next: VendorMembershipResolver | undefined): void {
  resolver = next;
}
