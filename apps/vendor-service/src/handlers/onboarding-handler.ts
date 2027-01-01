import { LambdaRequest } from '@api-hub/utils';

import { withApiHandler } from "@api-hub/middleware";
import { getOnboardingController } from '../controllers/onboarding.controller';

const controller = getOnboardingController();

export const handleGetvendoronboarding = withApiHandler(
  {
    operation: 'getvendoronboarding',
  },
  async (request: LambdaRequest) => controller.handleGetvendoronboarding(request),
);

export const handleSubmitvendorforreview = withApiHandler(
  {
    operation: 'submitvendorforreview',
  },
  async (request: LambdaRequest) =>
    controller.handleSubmitvendorforreview(request),
);
