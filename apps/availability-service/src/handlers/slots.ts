import { withApiHandler } from "@api-hub/middleware";
import { LambdaRequest } from "@api-hub/utils";

import {
    getSlotsController
} from "../controllers/slots.controller";

const controller =
    getSlotsController();

export const handleGetslots =
    withApiHandler(
        {
            operation: "getslots",
        },
        async (request: LambdaRequest) =>
            controller.handleGetslots(request)
    );

export const handleGetslotid =
    withApiHandler(
        {
            operation: "getslotid",
        },
        async (request: LambdaRequest) =>
            controller.handleGetslotid(request)
    );
