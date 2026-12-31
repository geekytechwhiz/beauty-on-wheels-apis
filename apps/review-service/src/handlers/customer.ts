import { createdResponse, withApiHandler } from '@api-hub/middleware';
import type { LambdaRequest } from '@api-hub/utils';

import { paged } from '../http/cursor';
import { actorOf, requireUserId } from '../http/request';
import {
  parseCaseId,
  parseContext,
  parsePage,
  parseReportIssue,
  parseReviewId,
  parseRevise,
  parseSubmit,
} from '../schemas/requests.schema';
import { getReviewsService } from '../services/reviews.service';
import { getServiceIssuesService } from '../services/service-issues.service';

const created = (request: LambdaRequest, data: unknown) =>
  createdResponse(data, undefined, { correlationId: request.context.correlationId });

export const handleListReviewEligibility = withApiHandler(
  { operation: 'listMyReviewEligibility' },
  async (request: LambdaRequest) => {
    const userId = requireUserId(request);
    return paged({ list: 'pending', userId }, parsePage(request), (page) => getReviewsService().listPending(userId, page));
  },
);

export const handleGetReviewContext = withApiHandler(
  { operation: 'getMyVisitReviewContext' },
  async (request: LambdaRequest) => getReviewsService().context(requireUserId(request), parseContext(request)),
);

export const handleSubmitReview = withApiHandler(
  { operation: 'submitMyVisitReview', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    const actor = actorOf(request, requireUserId(request));
    return created(request, await getReviewsService().submit(actor, parseSubmit(request)));
  },
);

export const handleReviseReview = withApiHandler(
  { operation: 'reviseMyReview' },
  async (request: LambdaRequest) => {
    const actor = actorOf(request, requireUserId(request));
    return getReviewsService().revise(actor, parseRevise(request));
  },
);

export const handleListReviews = withApiHandler(
  { operation: 'listMyReviews' },
  async (request: LambdaRequest) => {
    const userId = requireUserId(request);
    return paged({ list: 'reviews', userId }, parsePage(request), (page) => getReviewsService().list(userId, page));
  },
);

export const handleGetReview = withApiHandler(
  { operation: 'getMyReview' },
  async (request: LambdaRequest) => getReviewsService().get(requireUserId(request), parseReviewId(request)),
);

export const handleReportServiceIssue = withApiHandler(
  { operation: 'reportMyServiceIssue', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    const actor = actorOf(request, requireUserId(request));
    return created(request, await getServiceIssuesService().create(actor, parseReportIssue(request)));
  },
);

export const handleListServiceIssues = withApiHandler(
  { operation: 'listMyServiceIssues' },
  async (request: LambdaRequest) => {
    const userId = requireUserId(request);
    return paged({ list: 'issues', userId }, parsePage(request), (page) => getServiceIssuesService().list(userId, page));
  },
);

export const handleGetServiceIssue = withApiHandler(
  { operation: 'getMyServiceIssue' },
  async (request: LambdaRequest) => getServiceIssuesService().get(requireUserId(request), parseCaseId(request)),
);
