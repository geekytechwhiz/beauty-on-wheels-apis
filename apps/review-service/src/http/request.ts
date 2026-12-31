import { isPlatformAdminRole } from '@api-hub/authentication-core';
import { ForbiddenError, UnauthorizedError, ValidationError, type LambdaRequest } from '@api-hub/utils';

import type { Actor } from '../services/configuration.service';

/**
 * The application user id from the authorizer. A Cognito subject alone is refused: visits carry
 * the application id. Nothing in the path, query or body can change who the caller is.
 */
export function requireUserId(request: LambdaRequest): string {
  const userId = request.context.authContext?.userId?.trim();
  if (!userId) throw new UnauthorizedError('Authenticated user id is required');
  return userId;
}

export function requireAdmin(request: LambdaRequest): string {
  const userId = requireUserId(request);
  if (!isPlatformAdminRole(request.context.authContext?.roles ?? [])) {
    throw new ForbiddenError('Administrator access is required');
  }
  return userId;
}

/** Who asks for a change. Every change needs an Idempotency-Key. */
export function actorOf(request: LambdaRequest, userId: string): Actor {
  const header = Object.entries(request.event?.headers ?? {}).find(([name]) => name.toLowerCase() === 'idempotency-key');
  const idempotencyKey = typeof header?.[1] === 'string' ? header[1].trim() : '';
  if (!idempotencyKey || idempotencyKey.length > 128) {
    throw new ValidationError('Idempotency-Key header is required, at most 128 characters');
  }
  return { userId, idempotencyKey, correlationId: request.context.correlationId };
}
