import { LambdaRequest } from "@api-hub/utils";

import {
    BookingsService,
    getBookingsService
} from "../services/bookings.service";

export class BookingsController {

    constructor(

        private readonly service: BookingsService =
            getBookingsService()

    ) {}

    async handleGetbookings(
        request: LambdaRequest
    ) {
        return this.service.getbookings(request);

    }

    async handlePostbookings(
        request: LambdaRequest
    ) {

        return this.service.postbookings(
            request
        );

    }

    async handleGetbookingid(
        request: LambdaRequest
    ) {

        return this.service.getbookingid(
            request
        );

    }

    async handlePostconfirm(
        request: LambdaRequest
    ) {

        return this.service.postconfirm(
            request
        );

    }

    async handlePostcancel(
        request: LambdaRequest
    ) {

        return this.service.postcancel(
            request
        );

    }
}

let controller: BookingsController;

export function getBookingsController() {

    if (!controller) {

        controller =
            new BookingsController();

    }

    return controller;

}
