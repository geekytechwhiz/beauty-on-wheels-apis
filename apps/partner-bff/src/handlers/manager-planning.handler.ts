import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { LambdaAvailabilityInternalClient } from '../clients/availability-internal.client';
import { HttpPartnerInternalClient } from '../clients/partner-internal.client';
import { ManagerPlanningService, parseManagerPlanningQuery } from '../features/manager-planning/manager-planning.service';
import { resolvePartnerActor } from '../shared/actor';
import { queryOf } from '../shared/http';

const client = new HttpPartnerInternalClient();
const service = new ManagerPlanningService(client, () => new Date(), new LambdaAvailabilityInternalClient());

export const handleManagerPlanning = withApiHandler(
  { operation: 'partnerManagerPlanning' },
  async (request: LambdaRequest) => {
    const actor = await resolvePartnerActor(request, client);
    return service.get(actor, parseManagerPlanningQuery(queryOf(request), new Date()));
  },
);
