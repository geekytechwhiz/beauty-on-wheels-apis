import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { LambdaAvailabilityInternalClient } from '../clients/availability-internal.client';
import { HttpPartnerInternalClient } from '../clients/partner-internal.client';
import { ManagerInsightsService } from '../features/manager-insights/manager-insights.service';
import { resolvePartnerActor } from '../shared/actor';

const client = new HttpPartnerInternalClient();
const service = new ManagerInsightsService(client, new LambdaAvailabilityInternalClient());

/** GET /partner/{vendorId}/manager/insights */
export const handleManagerInsights = withApiHandler(
  { operation: 'partnerManagerInsights' },
  async (request: LambdaRequest) => service.get(await resolvePartnerActor(request, client)),
);
