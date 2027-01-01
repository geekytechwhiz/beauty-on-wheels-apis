import { LambdaRequest } from "@api-hub/utils";

import {
    SlotsService,
    getSlotsService
} from "../services/slots.service";

export class SlotsController {

    constructor(

        private readonly service: SlotsService =
            getSlotsService()

    ) {}

    async handleGetslots(
        request: LambdaRequest
    ) {

        return this.service.getslots(
            request
        );

    }

    async handleGetslotid(
        request: LambdaRequest
    ) {

        return this.service.getslotid(
            request
        );

    }

}

let controller: SlotsController;

export function getSlotsController() {

    if (!controller) {

        controller =
            new SlotsController();

    }

    return controller;

}
