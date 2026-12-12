import { isInternalServiceAuth } from '@api-hub/authentication-core';
import { withApiHandler } from '@api-hub/middleware';
import { ForbiddenError, LambdaRequest } from '@api-hub/utils';

import {
  getPartnerManagerReadService,
  type PartnerManagerReadEvent,
} from '../services/partner-manager-read.service';

/** Filter keys accepted on the HTTP query string for local/debug and BFF parity. */
const QUERY_FILTER_KEYS = [
  'date',
  'dates',
  'communityId',
  'visitWindowId',
  'view',
  'tab',
  'pageSize',
  'cursor',
  'upcomingDays',
] as const;

function assertInternalService(request: LambdaRequest): void {
  if (!isInternalServiceAuth(request.context.authContext)) {
    throw new ForbiddenError('Internal service authentication is required');
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pickQueryFilters(source: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of QUERY_FILTER_KEYS) {
    const value = source[key];
    if (value === undefined || value === null || value === '') continue;
    picked[key] = value;
  }
  return picked;
}

/**
 * Build the domain read event from the HTTP adapter.
 *
 * Canonical BFF contract is POST body `{ actor, action, query }`.
 * Middleware folds API Gateway `queryStringParameters` into `request.params`,
 * so `?date=YYYY-MM-DD` must be merged into nested `query` or the service
 * silently falls back to "today" in the vendor timezone.
 *
 * Precedence: body.query wins over URL query string (BFF remains authoritative).
 */
export function buildPartnerManagerReadEvent(request: LambdaRequest): PartnerManagerReadEvent {
  const body = asRecord(request.body);
  const bodyQuery = asRecord(body.query);
  const httpQuery = pickQueryFilters(asRecord(request.params));
  return {
    ...body,
    query: {
      ...httpQuery,
      ...pickQueryFilters(bodyQuery),
    },
  };
}

/**
 * HTTP adapter for Partner BFF manager reads (home / work / planning).
 * Authenticated only by the platform internal bearer via the shared authorizer.
 * Delegated actor membership is revalidated inside PartnerManagerReadService.
 */
export const handlePartnerManagerRead = withApiHandler(
  { operation: 'internalPartnerManagerRead' },
  async (request: LambdaRequest) => {
    // assertInternalService(request);
    return getPartnerManagerReadService().read(buildPartnerManagerReadEvent(request));
  },
);
