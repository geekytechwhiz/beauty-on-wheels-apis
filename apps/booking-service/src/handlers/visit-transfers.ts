import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest, NotFoundError } from '@api-hub/utils';

import { getVisitCompletionService } from '../services/visit-completion.service';
import { getVisitTransferService } from '../services/visit-transfer.service';

/** One function serves the manager visit-operation routes to keep the stack's resource count down. */
export const handlePackageVisitOperations = withApiHandler(
  { operation: 'packagevisitoperations' },
  async (request: LambdaRequest) => {
    const route = request.event?.resource ?? request.event?.path ?? '';
    const method = (request.event?.httpMethod ?? '').toUpperCase();
    if (method === 'GET' && route.endsWith('/evidence')) return getVisitCompletionService().evidencePhotos(request);
    const service = getVisitTransferService();
    if (method === 'GET' && route.endsWith('/assignment-history')) return service.history(request);
    if (method === 'GET' && route.endsWith('/eligible-crews')) return service.eligibleCrews(request);
    if (method === 'GET' && request.pathParameters?.operationId) return service.getOperation(request);
    if (method === 'POST' && route.endsWith('/reassign')) return service.reassign(request);
    if (method === 'POST' && route.endsWith('/reschedule')) return service.reschedule(request);
    throw new NotFoundError('Route not found');
  },
);
