import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { LambdaAvailabilityInternalClient } from '../clients/availability-internal.client';
import { HttpPartnerInternalClient } from '../clients/partner-internal.client';
import { CapacityOverviewService } from '../features/capacity-overview/capacity-overview.service';
import { parseCapacityReadinessQuery } from '../features/capacity-readiness/capacity-readiness.service';
import { assertVendorId } from '../features/vendor-home/vendor-home.query';
import { resolvePartnerActor } from '../shared/actor';

const client = new HttpPartnerInternalClient();
const service = new CapacityOverviewService(client, new LambdaAvailabilityInternalClient());

/** GET /partner/{vendorId}/capacity; operationId getVendorCapacityOverview. */
export const handleCapacityOverview = withApiHandler(
  { operation: 'getVendorCapacityOverview' },
  async (request: LambdaRequest) => {
    assertVendorId(request.pathParameters?.vendorId);
    const actor = await resolvePartnerActor(request, client);
    return service.get(actor, parseCapacityReadinessQuery(request.params as Record<string, unknown>));
  },
);
