import { LambdaRequest } from "@api-hub/utils";

import {
    VendorsService,
    getVendorsService
} from "../services/vendors.service";
import { VendorReviewService, getVendorReviewService } from "../services/vendor-review.service";

export class VendorsController {

    constructor(

        private readonly service: VendorsService =
            getVendorsService(),
        private readonly review: VendorReviewService = getVendorReviewService(),

    ) {}



    async handleCreatevendor(
        request: LambdaRequest
    ) {

        return this.service.createvendor(
            request
        );

    }
 


    async handleListvendors(
        request: LambdaRequest
    ) {

        return this.service.listvendors(
            request
        );

    }



    async handleGetvendor(
        request: LambdaRequest
    ) {

        return this.service.getvendor(
            request
        );

    }

    async handleGetMyVendor(request: LambdaRequest) {
        return this.service.getVendorByOwnerUserId(request);
    }



    async handleUpdatevendor(
        request: LambdaRequest
    ) {

        return this.service.updatevendor(
            request
        );

    }

    async handleAcceptVendorDetails(request: LambdaRequest) {
        return this.service.acceptVendorDetails(request);
    }

    async handleGetPlatformTerms(request: LambdaRequest) {
        return this.service.getPlatformTerms(request);
    }

    async handleAcceptPlatformTerms(request: LambdaRequest) {
        return this.service.acceptPlatformTerms(request);
    }



    async handleUpdatevendorstatus(
        request: LambdaRequest
    ) {

        return this.service.updatevendorstatus(
            request
        );

    }



    async handleUpdatevendoroperationalstatus(
        request: LambdaRequest
    ) {

        return this.service.updatevendoroperationalstatus(
            request
        );

    }

    async handleApprovevendor(request: LambdaRequest) {
        return this.service.approvevendor(request);
    }

    async handleRejectvendor(request: LambdaRequest) {
        return this.service.rejectvendor(request);
    }

    async handleRequestChanges(request: LambdaRequest) {
        return this.review.requestChanges(request);
    }

    async handleSetRestriction(request: LambdaRequest) {
        return this.review.setRestriction(request);
    }

    async handleLiftRestriction(request: LambdaRequest) {
        return this.review.liftRestriction(request);
    }

    async handleGetvendorstatushistory(request: LambdaRequest) {
        return this.service.getvendorstatushistory(request);
    }

}

let controller: VendorsController;

export function getVendorsController() {

    if (!controller) {

        controller =
            new VendorsController();

    }

    return controller;

}
