import { LambdaRequest } from '@api-hub/utils';
import { NotFoundError } from '@api-hub/utils';
import { createLogger, createChildLogger } from '@api-hub/observability';

import {
  ServiceAreasRepository,
  getServiceAreasRepository,
} from '../repositories/service-areas.repository';
import {
  VendorsRepository,
  getVendorsRepository,
} from '../repositories/vendors.repository';
import { ServiceAreasMapper } from '../mappers/service-areas.mapper';
import { ServiceArea } from '../types/api-types';
import { assertVendorAccess, getAuthenticatedUserId, getVendorId } from '../utils/helpers';

const baseLogger = createLogger({
  service: 'service-areas-service',
  redactPII: true,
});

export class ServiceAreasService {
  private readonly logger = createChildLogger(baseLogger, {
    service: 'ServiceAreasService',
  });

  constructor(
    private readonly repository: ServiceAreasRepository = getServiceAreasRepository(),
    private readonly vendorsRepository: VendorsRepository = getVendorsRepository(),
  ) {}

  private async requireAccessibleVendor(request: LambdaRequest, vendorId: string) {
    const item = await this.vendorsRepository.getVendorById(vendorId);
    if (!item) {
      throw new NotFoundError('Vendor not found');
    }
    assertVendorAccess(request, item);
    return item;
  }

  async listvendorserviceareas(
    request: LambdaRequest,
  ): Promise<{ data: ServiceArea[] }> {
    const userId = getAuthenticatedUserId(request);
    const vendorId = getVendorId(request);

    this.logger.info({
      event: 'listvendorserviceareas_start',
      userId,
      vendorId,
    });

    try {
      await this.requireAccessibleVendor(request, vendorId);
      const items = await this.repository.listServiceAreas(vendorId);
      const data = items.map((item) => ServiceAreasMapper.toDomain(item));

      this.logger.info({
        event: 'listvendorserviceareas_success',
        userId,
        vendorId,
        count: data.length,
      });

      return { data };
    } catch (error: any) {
      this.logger.error({
        event: 'listvendorserviceareas_failed',
        userId,
        vendorId,
        error: error.message,
      });
      throw error;
    }
  }
}

let service: ServiceAreasService;

export function getServiceAreasService() {
  if (!service) {
    service = new ServiceAreasService();
  }

  return service;
}
