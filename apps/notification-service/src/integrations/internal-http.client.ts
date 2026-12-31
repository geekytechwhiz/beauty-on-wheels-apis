import { createLogger } from '@api-hub/observability';
import { BaseError } from '@api-hub/utils';
import { z } from 'zod';

import { env } from '../configs/env.config';

const logger = createLogger({ service: 'notification-internal-http-client', redactPII: true });

const TIMEOUT_MS = 4_000;

/** The owner service could not answer. Callers retry or refuse; they never assume an answer. */
export class DependencyUnavailableError extends BaseError {
  constructor(dependency: string) {
    super(`${dependency} is unavailable`, 503, 'DEPENDENCY_UNAVAILABLE', undefined, { retryable: true });
    this.name = 'DependencyUnavailableError';
  }
}

interface InternalRequest<T> {
  dependency: string;
  baseUrl: string;
  path: string;
  method: 'GET' | 'POST';
  body?: unknown;
  schema: z.ZodType<T>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Looked up per call, so instrumentation that wraps `fetch` later still applies. */
const globalFetch: FetchLike = (url, init) => fetch(url, init);

async function callInternal<T>(request: InternalRequest<T>, fetcher: FetchLike): Promise<T> {
  const fail = (reason: string): never => {
    logger.warn({ event: 'internal_dependency_failed', dependency: request.dependency, reason });
    throw new DependencyUnavailableError(request.dependency);
  };
  if (!request.baseUrl.trim() || !env.INTERNAL_SERVICE_TOKEN.trim()) return fail('notConfigured');

  let payload: unknown;
  try {
    const response = await fetcher(`${request.baseUrl.replace(/\/+$/, '')}${request.path}`, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${env.INTERNAL_SERVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return fail(`status${response.status}`);
    payload = await response.json();
  } catch (error) {
    if (error instanceof DependencyUnavailableError) throw error;
    return fail(error instanceof Error ? error.name : 'unknown');
  }
  const parsed = z.object({ data: request.schema }).safeParse(payload);
  return parsed.success ? (parsed.data.data as T) : fail('invalidResponse');
}

export interface PushPreferences {
  push: boolean;
  whatsapp?: boolean;
  timezone?: string;
  /** BCP 47 tag chosen in the app, for example `ml-IN`. */
  language?: string;
  /** Present only after the user has saved preferences. */
  updatedAt?: string;
}

/** User Service owns channel preferences. They are read at send time and never copied here. */
export class UserPreferencesClient {
  constructor(private readonly fetcher: FetchLike = globalFetch) {}

  async get(userId: string): Promise<PushPreferences> {
    return callInternal(
      {
        dependency: 'User preferences',
        baseUrl: env.USER_BASE_URL,
        path: `/users/${encodeURIComponent(userId)}/preferences`,
        method: 'GET',
        schema: z.object({
          push: z.boolean(),
          whatsapp: z.boolean().optional(),
          timezone: z.string().optional(),
          language: z.string().optional(),
          updatedAt: z.string().optional(),
        }),
      },
      this.fetcher,
    );
  }
}

export interface UserContact {
  id: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  status?: string;
}

export class UserContactClient {
  constructor(private readonly fetcher: FetchLike = globalFetch) {}

  async get(userId: string): Promise<UserContact> {
    return callInternal(
      {
        dependency: 'User contact',
        baseUrl: env.USER_BASE_URL,
        path: `/users/${encodeURIComponent(userId)}`,
        method: 'GET',
        schema: z.object({
          id: z.string().min(1),
          firstName: z.string().optional(),
          lastName: z.string().optional(),
          phone: z.string().optional(),
          status: z.string().optional(),
        }),
      },
      this.fetcher,
    );
  }
}

const OperationalAccessSchema = z.object({
  role: z.enum(['owner', 'staff', 'none']),
  vendorId: z.string().min(1).optional(),
  staffId: z.string().min(1).optional(),
  active: z.boolean(),
});

export type OperationalAccess = z.infer<typeof OperationalAccessSchema>;

/** Vendor Service owns manager and crew membership. */
export class VendorMembershipClient {
  constructor(private readonly fetcher: FetchLike = globalFetch) {}

  async get(userId: string): Promise<OperationalAccess> {
    return callInternal(
      {
        dependency: 'Vendor membership',
        baseUrl: env.VENDOR_BASE_URL,
        path: '/internal/operational-access',
        method: 'POST',
        body: { userId },
        schema: OperationalAccessSchema,
      },
      this.fetcher,
    );
  }
}

const RecipientsSchema = z.object({
  vendorId: z.string().min(1),
  managerUserIds: z.array(z.string().min(1)),
  crews: z.array(
    z.object({
      crewId: z.string().min(1),
      staff: z.array(z.object({ staffId: z.string().min(1), userId: z.string().min(1) })),
    }),
  ),
});

export type VendorRecipients = z.infer<typeof RecipientsSchema>;

/** Current managers and crew members of one vendor, read from Vendor Service every time. */
export class VendorRecipientsClient {
  constructor(private readonly fetcher: FetchLike = globalFetch) {}

  async get(vendorId: string): Promise<VendorRecipients> {
    const recipients = await callInternal(
      {
        dependency: 'Vendor recipients',
        baseUrl: env.VENDOR_BASE_URL,
        path: '/internal/notification-recipients',
        method: 'POST',
        body: { vendorId },
        schema: RecipientsSchema,
      },
      this.fetcher,
    );
    // An answer about another vendor must never reach this vendor's people.
    if (recipients.vendorId !== vendorId) throw new DependencyUnavailableError('Vendor recipients');
    return recipients;
  }
}
