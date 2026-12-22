import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { HttpPartnerInternalClient } from '../clients/partner-internal.client';
import { LambdaVendorAvailabilitySource } from '../clients/vendor-availability.client';
import { assertVendorId } from '../features/vendor-home/vendor-home.query';
import {
  parseVendorAvailabilityQuery,
  VendorAvailabilityService,
} from '../features/vendor-availability/vendor-availability.service';
import { resolvePartnerActor } from '../shared/actor';

const client = new HttpPartnerInternalClient();
const service = new VendorAvailabilityService(client, new LambdaVendorAvailabilitySource());

/** GET /partner/{vendorId}/availability; operationId getVendorPackageAvailability. */
export const handleVendorAvailability = withApiHandler(
  { operation: 'getVendorPackageAvailability' },
  async (request: LambdaRequest) => {
    assertVendorId(request.pathParameters?.vendorId);
    const actor = await resolvePartnerActor(request, client);
    const query = parseVendorAvailabilityQuery(request.params as Record<string, unknown>);
    return service.get(actor, query);
  },
);
