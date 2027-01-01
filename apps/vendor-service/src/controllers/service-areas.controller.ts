import { LambdaRequest } from "@api-hub/utils";

import {
    ServiceAreasService,
    getServiceAreasService
} from "../services/service-areas.service";

export class ServiceAreasController {

    constructor(

        private readonly service: ServiceAreasService =
            getServiceAreasService()

    ) {}

    async handleListvendorserviceareas(
        request: LambdaRequest
    ) {

        return this.service.listvendorserviceareas(
            request
        );

    }

}

let controller: ServiceAreasController;

export function getServiceAreasController() {

    if (!controller) {

        controller =
            new ServiceAreasController();

    }

    return controller;

}
