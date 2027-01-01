import { withVendorApiHandler } from "./with-vendor-handler";
import { LambdaRequest } from "@api-hub/utils";

import {
    getServiceAreasController
} from "../controllers/service-areas.controller";


const controller =
    getServiceAreasController();

export const handleListvendorserviceareas =
    withVendorApiHandler(
        {
            operation: "listvendorserviceareas",
        },
        async (request: LambdaRequest) =>
            controller.handleListvendorserviceareas(request)
    );
