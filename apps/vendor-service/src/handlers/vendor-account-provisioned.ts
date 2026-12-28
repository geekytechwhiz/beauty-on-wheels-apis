import {
  onEvent,
  VendorAccountProvisionedEvent,
  type VendorAccountProvisionedPayload,
} from '@api-hub/event-platform';
import { getLogger } from '@api-hub/observability';

import { VendorsRepository } from '../repositories/vendors.repository';
import { linkVendorOwner } from '../services/vendor-owner-linkage';

/**
 * Completes vendor ↔ identity linkage after Identity finishes Cognito/user/role work.
 * Account provisioning "COMPLETED" means: identityId + ownerUserId linked and
 * VENDOR role was assigned by Identity. Email verification is tracked separately.
 */
export function createVendorAccountProvisionedHandler(
  repository = new VendorsRepository(),
) {
  return onEvent({
    operation: 'vendor.account.provisioned.processed',
    events: [
      {
        schema: VendorAccountProvisionedEvent,
        handler: async ({ ...payload }) => {
          const event = payload as VendorAccountProvisionedPayload;
          const vendor = await repository.getVendorById(event.vendorId);
          if (!vendor) {
            getLogger().info('vendor_account_provisioned_skipped_missing', {
              vendorId: event.vendorId,
              operation: 'vendor.account.linkage',
              outcome: 'skipped',
            });
            return;
          }

          // Partner login resolves vendors via VendorOwner GSI1 + ownership lock.
          await linkVendorOwner(repository, vendor, {
            userId: event.userId,
            identityId: event.identityId,
          });

          getLogger().info('vendor_account_linkage_completed', {
            vendorId: event.vendorId,
            correlationId: (payload as { meta?: { correlationId?: string } }).meta
              ?.correlationId,
            operation: 'vendor.account.linkage',
            outcome: 'completed',
          });
        },
      },
    ],
  });
}

export const handler = createVendorAccountProvisionedHandler();
