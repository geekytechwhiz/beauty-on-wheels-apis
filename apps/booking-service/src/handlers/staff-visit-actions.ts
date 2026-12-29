import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { getStaffVisitActionsService } from '../services/staff-visit-actions.service';

export const handleStartStaffVisit = withApiHandler(
  { operation: 'startstaffpackagevisit' },
  async (request: LambdaRequest) => getStaffVisitActionsService().start(request),
);

export const handleCompleteStaffVisit = withApiHandler(
  { operation: 'completestaffpackagevisit' },
  async (request: LambdaRequest) => getStaffVisitActionsService().complete(request),
);

export const handleMissStaffVisit = withApiHandler(
  { operation: 'missstaffpackagevisit' },
  async (request: LambdaRequest) => getStaffVisitActionsService().miss(request),
);
