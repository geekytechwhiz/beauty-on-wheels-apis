import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { getCrewAssignmentsService } from '../services/crew-assignments.service';

export const handleUnassignCrew = withApiHandler(
  { operation: 'unassignvendorpackagevisit' },
  async (request: LambdaRequest) => getCrewAssignmentsService().remove(request),
);
