import { ConditionalWriteConflictError } from '@api-hub/utils';

import { OwnerMapper } from '../mappers/owner.mapper';
import { VendorsRepository } from '../repositories/vendors.repository';
import { VendorDdbItem } from '../types/repository.types';

export class VendorOwnerLinkConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VendorOwnerLinkConflictError';
  }
}

/**
 * Links a vendor to the Identity account that owns it: profile owner/identity
 * fields, the VendorOwner GSI1 item, and the OWNER#<userId> ownership lock.
 * Idempotent; refuses to re-point a vendor already linked to another account.
 */
export async function linkVendorOwner(
  repository: VendorsRepository,
  vendor: VendorDdbItem,
  link: { userId: string; identityId?: string },
): Promise<VendorDdbItem> {
  if (link.identityId && vendor.identityId && vendor.identityId !== link.identityId) {
    throw new VendorOwnerLinkConflictError('Vendor identity link conflict');
  }
  if (vendor.ownerUserId && vendor.ownerUserId !== link.userId) {
    throw new VendorOwnerLinkConflictError('Vendor owner user link conflict');
  }

  let linked = vendor;
  const alreadyComplete =
    vendor.accountProvisioningStatus === 'COMPLETED' &&
    vendor.ownerUserId === link.userId &&
    (!link.identityId || vendor.identityId === link.identityId);

  if (!alreadyComplete) {
    const timestamp = new Date().toISOString();
    linked = {
      ...vendor,
      identityId: link.identityId ?? vendor.identityId,
      ownerUserId: link.userId,
      accountProvisioningStatus: 'COMPLETED',
      accountProvisionedAt: vendor.accountProvisionedAt ?? timestamp,
      accountProvisioningFailure: undefined,
      updatedAt: timestamp,
    };
    await repository.updateVendor(linked);
  }

  await ignoreExisting(() =>
    repository.putIfAbsent(
      OwnerMapper.initialOwner(vendor.vendorId, link.userId) as unknown as Record<
        string,
        unknown
      >,
    ),
  );
  await ignoreExisting(() =>
    repository.putOwnershipIfAbsent(
      OwnerMapper.ownershipClaim(vendor.vendorId, link.userId),
    ),
  );

  return linked;
}

async function ignoreExisting(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!(error instanceof ConditionalWriteConflictError)) {
      throw error;
    }
  }
}
