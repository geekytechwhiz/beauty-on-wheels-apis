import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { LambdaAvailabilityInternalClient } from '../clients/availability-internal.client';
import { HttpPartnerInternalClient } from '../clients/partner-internal.client';
import { ManagerOutlookService, parseManagerOutlookQuery } from '../features/manager-outlook/manager-outlook.service';
import { resolvePartnerActor } from '../shared/actor';
import { queryOf } from '../shared/http';

const client = new HttpPartnerInternalClient();
const service = new ManagerOutlookService(client, new LambdaAvailabilityInternalClient());

/** GET /partner/{vendorId}/manager/outlook */
export const handleManagerOutlook = withApiHandler(
  { operation: 'partnerManagerOutlook' },
  async (request: LambdaRequest) => {
    const actor = await resolvePartnerActor(request, client);
    return service.get(actor, parseManagerOutlookQuery(queryOf(request), new Date()));
  },
);
