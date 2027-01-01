import { withApiHandler, createdResponse } from "@api-hub/middleware";
import { LambdaRequest } from "@api-hub/utils";

import {
    getBookingsController
} from "../controllers/bookings.controller";

import {
    validateCreateBooking,
} from "../schemas/bookings.schema";

const controller =
    getBookingsController();

export const handleGetbookings =
    withApiHandler(
        {
            operation: "getbookings",
        },
        async (request: LambdaRequest) =>
            controller.handleGetbookings(request)
    );

export const handlePostbookings =
    withApiHandler(
        {
            operation: "postbookings",
            validator: (request: LambdaRequest) => { validateCreateBooking(request); },
            useLegacyResponseFormat: true
        },
        async (request: LambdaRequest) => {
            const result = await controller.handlePostbookings(request);
            return createdResponse(result, {
                title: 'BOOKING_CREATED',
                description: 'Booking created successfully',
                severity: 'SUCCESS'
            }, {
                correlationId: (request.context as any)?.correlationId
            });
        }
    );

export const handleGetbookingid =
    withApiHandler(
        {
            operation: "getbookingid",
        },
        async (request: LambdaRequest) =>
            controller.handleGetbookingid(request)
    );

export const handlePostconfirm =
    withApiHandler(
        {
            operation: "postconfirm",
        },
        async (request: LambdaRequest) =>
            controller.handlePostconfirm(request)
    );

export const handlePostcancel =
    withApiHandler(
        {
            operation: "postcancel",
        },
        async (request: LambdaRequest) =>
            controller.handlePostcancel(request)
    );
