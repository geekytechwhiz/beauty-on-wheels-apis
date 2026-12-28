import { LambdaRequest, UnauthorizedError } from "@api-hub/utils";

import {
    StaffService,
    getStaffService
} from "../services/staff.service";

export class StaffController {

    constructor(

        private readonly service: StaffService =
            getStaffService()

    ) {}



    async handleListvendorstaff(
        request: LambdaRequest
    ) {

        return this.service.listvendorstaff(
            request
        );

    }



    async handleCreatevendorstaff(
        request: LambdaRequest
    ) {

        return this.service.createvendorstaff(
            request
        );

    }



    async handleGetvendorstaff(
        request: LambdaRequest
    ) {

        return this.service.getvendorstaff(
            request
        );

    }


    async handleGetStaffByUserId(
        request: LambdaRequest
    ) {
        const userId = request.context.authContext?.userId;
        if (!userId) {
            throw new UnauthorizedError('Unauthorized');
        }
        return this.service.getStaffByUserId(userId);
    }


    async handleUpdatevendorstaff(
        request: LambdaRequest
    ) {

        return this.service.updatevendorstaff(
            request
        );

    }



    async handleReactivatevendorstaff(
        request: LambdaRequest
    ) {
        return this.service.reactivatevendorstaff(request);
    }

    async handleDeactivatevendorstaff(
        request: LambdaRequest
    ) {

        return this.service.deactivatevendorstaff(
            request
        );

    }

}

let controller: StaffController;

export function getStaffController() {

    if (!controller) {

        controller =
            new StaffController();

    }

    return controller;

}
