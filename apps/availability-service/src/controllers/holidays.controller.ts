import { LambdaRequest } from "@api-hub/utils";

import {
    HolidaysService,
    getHolidaysService
} from "../services/holidays.service";

export class HolidaysController {

    constructor(

        private readonly service: HolidaysService =
            getHolidaysService()

    ) {}

    async handlePostslotholds(
        request: LambdaRequest
    ) {

        return this.service.postslotholds(
            request
        );

    }

    async handleDeleteslothold(
        request: LambdaRequest
    ) {

        return this.service.deleteslothold(
            request
        );

    }

}

let controller: HolidaysController;

export function getHolidaysController() {

    if (!controller) {

        controller =
            new HolidaysController();

    }

    return controller;

}
