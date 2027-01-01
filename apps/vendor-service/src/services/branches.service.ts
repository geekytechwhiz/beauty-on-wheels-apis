import { LambdaRequest } from '@api-hub/utils';
import { NotFoundError } from '@api-hub/utils';

import {
  BranchesRepository,
  getBranchesRepository,
} from '../repositories/branches.repository';
import {
  VendorsRepository,
  getVendorsRepository,
} from '../repositories/vendors.repository';
import { BranchesMapper } from '../mappers/bank-and-branches.mapper';
import { VendorBranch } from '../types/api-types';
import { assertVendorAccess, getVendorId } from '../utils/helpers';

export class BranchesService {
  constructor(
    private readonly repository: BranchesRepository = getBranchesRepository(),
    private readonly vendorsRepository: VendorsRepository = getVendorsRepository(),
  ) {}

  private async requireAccessibleVendor(request: LambdaRequest) {
    const vendorId = getVendorId(request);
    const vendor = await this.vendorsRepository.getVendorById(vendorId);
    if (!vendor) {
      throw new NotFoundError('Vendor not found');
    }
    assertVendorAccess(request, vendor);
    return vendor;
  }

  async listvendorbranches(
    request: LambdaRequest,
  ): Promise<{ data: VendorBranch[] }> {
    const vendor = await this.requireAccessibleVendor(request);
    const items = await this.repository.listBranches(vendor.vendorId);
    return { data: items.map((item) => BranchesMapper.toDomain(item)) };
  }
}

let service: BranchesService;

export function getBranchesService() {
  if (!service) {
    service = new BranchesService();
  }
  return service;
}
