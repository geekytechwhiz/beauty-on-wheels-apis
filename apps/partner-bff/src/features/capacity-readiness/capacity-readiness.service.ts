import { ValidationError } from '@api-hub/utils';

import type {
  AvailabilityInternalClient,
  VendorCapacityReadiness,
} from '../../clients/availability-internal.client';
import type { PartnerActor, PartnerInternalClient } from '../../clients/partner-internal.client';
import { assertVendorCapacityAccess } from '../vendor-availability/vendor-availability.service';

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export interface CapacityReadinessQuery {
  fromDate?: string;
  toDate?: string;
  communityId?: string;
}

export interface CapacityReadinessResponse extends VendorCapacityReadiness {
  schemaVersion: '1.0';
  asOf: string;
}

export function parseCapacityReadinessQuery(params: Record<string, unknown> | undefined): CapacityReadinessQuery {
  const query: CapacityReadinessQuery = {};
  for (const field of ['fromDate', 'toDate'] as const) {
    const value = params?.[field];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || !CIVIL_DATE.test(value.trim())) throw new ValidationError(`${field} must be YYYY-MM-DD`);
    query[field] = value.trim();
  }
  if ((query.fromDate === undefined) !== (query.toDate === undefined)) {
    throw new ValidationError('fromDate and toDate must be supplied together');
  }
  const communityId = params?.communityId;
  if (communityId !== undefined && communityId !== '') {
    if (typeof communityId !== 'string' || !ID.test(communityId.trim())) throw new ValidationError('communityId is invalid');
    query.communityId = communityId.trim();
  }
  return query;
}

/**
 * Phase 8.4 G-06: commitment inventory readiness for the authorized vendor. Advisory;
 * a vendor without V2 pools is `notConfigured`, never a zero-capacity vendor.
 */
export class CapacityReadinessService {
  constructor(
    private readonly client: PartnerInternalClient,
    private readonly availability: AvailabilityInternalClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async get(actor: PartnerActor, query: CapacityReadinessQuery): Promise<CapacityReadinessResponse> {
    await assertVendorCapacityAccess(this.client, actor);
    const readiness = await this.availability.getVendorCapacityReadiness({ ...query, vendorId: actor.vendorId });
    return { schemaVersion: '1.0', asOf: this.now().toISOString(), ...readiness };
  }
}
