import { withVendorApiHandler } from "./with-vendor-handler";
import { LambdaRequest } from '@api-hub/utils';

import { getBranchesController } from '../controllers/branches.controller';

const controller = getBranchesController();

export const handleListvendorbranches = withVendorApiHandler(
  { operation: 'listvendorbranches' },
  async (request: LambdaRequest) => controller.handleListvendorbranches(request),
);
