import { createHmac, timingSafeEqual } from 'crypto';

import { ValidationError } from '@api-hub/utils';

import { env } from '../configs/env.config';

/** A token works only for the list and the caller it was made for. */
export interface CursorScope {
  list: string;
  userId: string;
}

function signature(scope: CursorScope, position: string): Buffer {
  const secret = env.CURSOR_SIGNING_SECRET;
  if (!secret) throw new Error('CURSOR_SIGNING_SECRET is not configured');
  return createHmac('sha256', secret).update(JSON.stringify([scope.list, scope.userId, position])).digest();
}

export function encodeCursor(scope: CursorScope, position: string): string {
  return `${Buffer.from(position).toString('base64url')}.${signature(scope, position).toString('base64url')}`;
}

export function decodeCursor(scope: CursorScope, token: string): string {
  const [encoded = '', signed = ''] = token.split('.');
  const position = Buffer.from(encoded, 'base64url').toString('utf8');
  const expected = signature(scope, position);
  const actual = Buffer.from(signed, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new ValidationError('nextToken is not valid for this list');
  }
  return position;
}

/** Runs a list and turns its position into a signed token. */
export async function paged<T>(
  scope: CursorScope,
  query: { limit: number; nextToken?: string },
  load: (page: { limit: number; after?: string }) => Promise<{ items: T[]; next?: string }>,
): Promise<{ items: T[]; nextToken?: string }> {
  const page = await load({ limit: query.limit, after: query.nextToken ? decodeCursor(scope, query.nextToken) : undefined });
  return { items: page.items, ...(page.next ? { nextToken: encodeCursor(scope, page.next) } : {}) };
}
