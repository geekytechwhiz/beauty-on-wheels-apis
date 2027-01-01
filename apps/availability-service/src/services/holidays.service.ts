import { LambdaRequest } from '@api-hub/utils';

import { getHoldsService, HoldsService } from './holds.service';

export class HolidaysService {
  constructor(private readonly holds: HoldsService = getHoldsService()) {}

  async postslotholds(request: LambdaRequest) {
    return this.holds.postslotholds(request);
  }

  async deleteslothold(request: LambdaRequest) {
    return this.holds.deleteslothold(request);
  }
}

let service: HolidaysService;

export function getHolidaysService(): HolidaysService {
  if (!service) {
    service = new HolidaysService();
  }
  return service;
}
