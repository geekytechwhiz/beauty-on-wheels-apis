import type { AvailabilityInternalClient, VendorCapacityOverview } from '../../clients/availability-internal.client';
import type { PartnerActor, PartnerInternalClient } from '../../clients/partner-internal.client';
import type { CapacityReadinessQuery } from '../capacity-readiness/capacity-readiness.service';
import { assertVendorCapacityAccess } from '../vendor-availability/vendor-availability.service';

export type CapacityOverviewResponse = VendorCapacityOverview & { schemaVersion: '1.0'; asOf: string };

/** Working minutes, commercial limits and open issues of the authorized vendor. */
export class CapacityOverviewService {
  constructor(
    private readonly client: PartnerInternalClient,
    private readonly availability: Pick<AvailabilityInternalClient, 'getVendorCapacityOverview'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async get(actor: PartnerActor, query: CapacityReadinessQuery): Promise<CapacityOverviewResponse> {
    await assertVendorCapacityAccess(this.client, actor);
    const overview = await this.availability.getVendorCapacityOverview({ ...query, vendorId: actor.vendorId });
    return { schemaVersion: '1.0', asOf: this.now().toISOString(), ...overview };
  }
}
