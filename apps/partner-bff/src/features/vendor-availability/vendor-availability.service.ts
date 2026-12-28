import { BaseError, ForbiddenError, ValidationError } from '@api-hub/utils';

import type { PartnerActor, PartnerInternalClient } from '../../clients/partner-internal.client';
import type {
  VendorAvailabilitySource,
  VendorPackageAvailabilityView,
} from '../../clients/vendor-availability.client';
import { isPlatformAdminActor } from '../../shared/actor';

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CAPACITY_PERMISSION = 'communities:manage';

export interface VendorAvailabilityRequest {
  capacityPoolId?: string;
  fromDate?: string;
  toDate?: string;
}

export function parseVendorAvailabilityQuery(params: Record<string, unknown> | undefined): VendorAvailabilityRequest {
  const query: VendorAvailabilityRequest = {};
  for (const field of ['capacityPoolId', 'fromDate', 'toDate'] as const) {
    const value = params?.[field];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || !value.trim() || value.length > 128) throw new ValidationError(`${field} is invalid`);
    if (field !== 'capacityPoolId' && !CIVIL_DATE.test(value)) throw new ValidationError(`${field} must be YYYY-MM-DD`);
    query[field] = value.trim();
  }
  return query;
}

/**
 * Vendor-scoped crew-minute balances and discovery status. The vendor id sent
 * to Availability is the authorized actor's, never a client value, and only
 * owners, holders of `communities:manage` or platform admins may read it, the
 * same policy as the vendor-home capacity widgets.
 */
export class VendorAvailabilityService {
  constructor(
    private readonly client: PartnerInternalClient,
    private readonly source: VendorAvailabilitySource,
  ) {}

  async get(actor: PartnerActor, query: VendorAvailabilityRequest): Promise<VendorPackageAvailabilityView> {
    await assertVendorCapacityAccess(this.client, actor);
    return this.source.getVendorPackageAvailability({ ...query, vendorId: actor.vendorId });
  }
}

/** Owner, holder of `communities:manage`, or platform admin. Fails closed without vendor context. */
export async function assertVendorCapacityAccess(client: PartnerInternalClient, actor: PartnerActor): Promise<void> {
  if (isPlatformAdminActor(actor.roles)) return;
  const context = await client.readVendor(actor, { includeVendorContext: true });
  const membership = context.vendorContext?.membership;
  if (!context.vendorContext) {
    throw new BaseError('Vendor context is unavailable', 502, 'DEPENDENCY_UNAVAILABLE', undefined, { retryable: true });
  }
  const grants = new Set([...actor.permissions, ...(membership?.permissions ?? [])]);
  if (membership?.role !== 'owner' && !grants.has(CAPACITY_PERMISSION)) {
    throw new ForbiddenError('Vendor capacity access is required');
  }
}
