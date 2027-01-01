import { LambdaRequest } from '@api-hub/utils';

import {
  BranchesService,
  getBranchesService,
} from '../services/branches.service';

export class BranchesController {
  constructor(
    private readonly service: BranchesService = getBranchesService(),
  ) {}

  async handleListvendorbranches(request: LambdaRequest) {
    return this.service.listvendorbranches(request);
  }
}

let controller: BranchesController;

export function getBranchesController() {
  if (!controller) {
    controller = new BranchesController();
  }
  return controller;
}
