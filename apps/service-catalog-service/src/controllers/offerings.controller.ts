import { LambdaRequest } from '@api-hub/utils';

import {
  CatalogOfferingsService,
  getCatalogOfferingsService,
  type OfferingApiResponse,
} from '../services/catalog-offerings.service';

export class OfferingsController {
  constructor(
    private readonly catalog: CatalogOfferingsService = getCatalogOfferingsService(),
  ) {}

  async handleGetOffering(request: LambdaRequest): Promise<OfferingApiResponse> {
    return this.catalog.getById(request);
  }
}

let controller: OfferingsController | undefined;

export function getOfferingsController(): OfferingsController {
  if (!controller) {
    controller = new OfferingsController();
  }
  return controller;
}
