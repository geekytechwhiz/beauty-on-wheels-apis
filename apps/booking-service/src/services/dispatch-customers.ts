import type { CustomerProfile } from '../domain/create-booking';
import { BookingError } from '../errors';
import type { UserGateway } from '../integrations/user.client';

const MAX_PARALLEL_READS = 10;
/** No new read starts after this. The last one may still take the 4 second HTTP timeout. */
const READ_BUDGET_MS = 6000;

/** Contact of the customer of one visit, read from User Service for each request. */
export interface DispatchCustomer {
  customerId: string;
  /** `unavailable`: User Service did not answer, so nothing is known about the contact. */
  profile: 'found' | 'notFound' | 'unavailable';
  name?: string;
  phone?: string;
}

/**
 * Reads each customer once. A failed read never fails the dispatch list,
 * because operations need the visits even when User Service is down.
 */
export async function readDispatchCustomers(
  customerIds: readonly string[],
  users: Pick<UserGateway, 'getProfile'>,
  authorizationHeader: string | undefined,
  now: () => number = Date.now,
): Promise<Map<string, DispatchCustomer>> {
  const customers = new Map<string, DispatchCustomer>();
  const queue = [...new Set(customerIds.filter(Boolean))];
  for (const customerId of queue) customers.set(customerId, { customerId, profile: 'unavailable' });

  const deadline = now() + READ_BUDGET_MS;
  const worker = async () => {
    while (queue.length > 0 && now() < deadline) {
      const customerId = queue.shift() as string;
      try {
        const profile = await users.getProfile(customerId, authorizationHeader);
        customers.set(customerId, toDispatchCustomer(customerId, profile));
      } catch (error) {
        if (error instanceof BookingError && error.statusCode === 404) {
          customers.set(customerId, { customerId, profile: 'notFound' });
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_READS, queue.length) }, worker));
  return customers;
}

function toDispatchCustomer(customerId: string, profile: CustomerProfile): DispatchCustomer {
  const name = [profile.firstName, profile.lastName].filter(Boolean).join(' ');
  return {
    customerId,
    profile: 'found',
    ...(name ? { name } : {}),
    ...(profile.phone ? { phone: profile.phone } : {}),
  };
}
