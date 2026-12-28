import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { LambdaAvailabilityInternalClient } from '../clients/availability-internal.client';
import { HttpPartnerInternalClient } from '../clients/partner-internal.client';
import {
  assertVendorId,
  parseVendorHomeQuery,
} from '../features/vendor-home/vendor-home.query';
import { VendorHomeService } from '../features/vendor-home/vendor-home.service';
import { resolvePartnerActor } from '../shared/actor';

const client = new HttpPartnerInternalClient();
const service = new VendorHomeService(client, () => new Date(), new LambdaAvailabilityInternalClient());

/**
 * Approved vendor-home BFF surface.
 * Route retained as GET /partner/{vendorId}/manager/home for compatibility.
 * operationId: getVendorHome (serverless documentation) / partnerManagerHome (runtime).
 */
export const handleManagerHome = withApiHandler(
  { operation: 'getVendorHome' },
  async (request: LambdaRequest) => {
    assertVendorId(request.pathParameters?.vendorId);
    const actor = await resolvePartnerActor(request, client);
    const query = parseVendorHomeQuery(request.params as Record<string, unknown>);
    return service.get(actor, query);
  },
);

/** Alias of getVendorHome at GET /partner/{vendorId}/home. */
export const handleVendorHome = withApiHandler(
  { operation: 'getVendorHome' },
  async (request: LambdaRequest) => {
    assertVendorId(request.pathParameters?.vendorId);
    const actor = await resolvePartnerActor(request, client);
    const query = parseVendorHomeQuery(request.params as Record<string, unknown>);
    return service.get(actor, query);
  },
);
