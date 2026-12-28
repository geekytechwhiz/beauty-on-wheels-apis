import { withApiHandler } from '@api-hub/middleware';
import { ForbiddenError, LambdaRequest, NotFoundError, ValidationError } from '@api-hub/utils';

import { getAuthenticatedUserId, isAdminCaller } from '../auth/access';
import { InvalidCursorError } from '../capacity-inventory/repositories/capacity-inventory.repository';
import { getCapacityOverviewService } from '../capacity-inventory/services/capacity-overview.service';
import { pathParam, queryValue } from '../utils/request';

type Query = Record<string, string | undefined>;

function query(request: LambdaRequest, names: readonly string[]): Query {
  return Object.fromEntries(names.map((name) => [name, queryValue(request, name)]));
}

const ROUTES: Record<string, (request: LambdaRequest) => Promise<unknown>> = {
  'GET /capacity/overview': (request) =>
    getCapacityOverviewService().getOverview(query(request, ['vendorId', 'communityId', 'fromDate', 'toDate'])),
  'GET /capacity/pools/{capacityPoolId}/calendar': (request) =>
    getCapacityOverviewService().getCalendar({
      ...query(request, ['fromDate', 'toDate']),
      capacityPoolId: pathParam(request, 'capacityPoolId'),
    }),
  'GET /capacity/issues': (request) =>
    getCapacityOverviewService().listIssues(query(request, ['vendorId', 'communityId', 'kind', 'limit', 'cursor'])),
};

/** Read-only capacity views for platform administrators. Partners use the Partner BFF. */
export const handleCapacityAdmin = withApiHandler({ operation: 'capacityadmin' }, async (request: LambdaRequest) => {
  getAuthenticatedUserId(request);
  if (!isAdminCaller(request)) throw new ForbiddenError('Administrator access is required');
  const event = request.event as { httpMethod?: string; resource?: string };
  const route = ROUTES[`${event.httpMethod} ${event.resource}`];
  if (!route) throw new NotFoundError('Route not found');
  try {
    return { data: await route(request) };
  } catch (error) {
    if (error instanceof InvalidCursorError) throw new ValidationError(error.message);
    throw error;
  }
});
