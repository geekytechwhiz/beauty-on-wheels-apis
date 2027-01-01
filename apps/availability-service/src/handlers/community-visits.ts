import { withApiHandler } from '@api-hub/middleware';
import { LambdaRequest, ValidationError } from '@api-hub/utils';

import { getCommunityVisitsService } from '../services/community-visits.service';
import { parseLimit, pathParam, queryValue } from '../utils/request';

const service = getCommunityVisitsService();

/** Canonical customer availability: bookable community visit occurrences. */
export const handleListCommunityAvailability = withApiHandler({ operation: 'listcommunityavailability' }, async (request: LambdaRequest) => {
  const fromDate = queryValue(request, 'fromDate') ?? queryValue(request, 'date');
  const toDate = queryValue(request, 'toDate') ?? queryValue(request, 'date') ?? fromDate;
  if (!fromDate || !toDate) throw new ValidationError('fromDate and toDate (or date) are required');
  return service.listBookableOccurrences(request, {
    communityId: pathParam(request, 'communityId'),
    fromDate,
    toDate,
    vendorId: queryValue(request, 'vendorId'),
    limit: parseLimit(queryValue(request, 'limit')),
    cursor: queryValue(request, 'nextToken') ?? queryValue(request, 'cursor'),
  });
});
