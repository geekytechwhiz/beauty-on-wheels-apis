import { ForbiddenError, LambdaRequest } from '@api-hub/utils';

import { resolveCallerVendor } from '../../integrations/vendor-self';

function actorId(request: LambdaRequest): string {
  const candidates = [
    request.context.userContext?.userId,
    request.context.authContext?.identityId,
    request.context.userContext?.identityId,
  ];
  const value = candidates.find((item) => typeof item === 'string' && item.trim());
  return value?.trim() ?? 'authorizer';
}

/** Vendor owner (manager) for catalog routes scoped to one vendorId. */
export async function assertCatalogVendorManager(
  request: LambdaRequest,
  vendorId: string,
): Promise<{ userId: string; vendorId: string }> {
  const requestedVendorId = vendorId.trim();
  const caller = await resolveCallerVendor(request);
  if (caller.vendorId !== requestedVendorId) {
    throw new ForbiddenError('Not authorized for this vendor');
  }
  if (caller.role !== 'owner') {
    throw new ForbiddenError('Vendor manager access is required');
  }
  return { userId: actorId(request), vendorId: requestedVendorId };
}
