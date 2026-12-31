import { UnauthorizedError, type LambdaRequest } from '@api-hub/utils';

import { NOTIFICATION_APP, type NotificationApp } from '../domain/constants';
import { customerScope, managerScope, staffScope, type InboxScope } from '../domain/keys';
import { VendorMembershipClient } from '../integrations/internal-http.client';

/**
 * The application user id from the authorizer. A Cognito subject alone is refused, as Booking
 * does: events carry the application id, so a subject would open an inbox nothing writes to.
 */
export function requireUserId(request: LambdaRequest): string {
  const userId = request.context.authContext?.userId?.trim();
  if (!userId) throw new UnauthorizedError('Authenticated user id is required');
  return userId;
}

/** Works out which inbox a user has in an app. Roles and vendor ids never come from the client. */
export class RecipientScopeService {
  constructor(private readonly memberships: Pick<VendorMembershipClient, 'get'> = new VendorMembershipClient()) {}

  /** Null when the user has no active role in the app. */
  async resolve(userId: string, appId: NotificationApp): Promise<InboxScope | null> {
    if (appId === NOTIFICATION_APP.CUSTOMER) return customerScope(userId);
    const access = await this.memberships.get(userId);
    if (!access.active || !access.vendorId) return null;
    if (access.role === 'owner') return managerScope(userId, access.vendorId);
    if (access.role === 'staff' && access.staffId) return staffScope(userId, access.vendorId, access.staffId);
    return null;
  }
}

let service: RecipientScopeService | undefined;

export function getRecipientScopeService(): RecipientScopeService {
  service ??= new RecipientScopeService();
  return service;
}
