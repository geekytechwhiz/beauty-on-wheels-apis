import { withApiHandler } from "@api-hub/middleware";
import { createdResponse, LambdaRequest } from "@api-hub/utils";

import {
    getHolidaysController
} from "../controllers/holidays.controller";

const controller =
    getHolidaysController();

export const handlePostslotholds =
    withApiHandler(
        {
            operation: "postslotholds",
            useLegacyResponseFormat: true,
        },
        async (request: LambdaRequest) =>
            createdResponse(
                await controller.handlePostslotholds(request),
                undefined,
                { correlationId: request.context.correlationId },
            )
    );

export const handleDeleteslothold =
    withApiHandler(
        {
            operation: "deleteslothold",
        },
        async (request: LambdaRequest) =>
            controller.handleDeleteslothold(request)
    );
