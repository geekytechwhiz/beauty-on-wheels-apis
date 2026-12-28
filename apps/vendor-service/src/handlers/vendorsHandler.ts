import { LambdaRequest } from "@api-hub/utils"; 

import {
  getVendorsController
} from "../controllers/vendors.controller";

import {
  validateAcceptPlatformTermsRequest,
  validateAcceptVendorDetailsRequest,
  validateApproveVendorRequest,
  validateCreateVendorRequest,
  validateRejectVendorRequest,
  validateUpdateOperationalStatusRequest,
  validateUpdateVendorRequest,
  validateUpdateVendorStatusRequest
} from "../schemas/vendors.schema";
import {
  validateRequestVendorChangesRequest,
  validateSetVendorRestrictionRequest,
} from "../schemas/vendor-review.schema";
import { withApiHandler } from "@api-hub/middleware";

const controller =
    getVendorsController();

 
export const handleCreatevendor =
    withApiHandler(
        {
            operation: "createvendor",
            validator: (request: LambdaRequest) => { validateCreateVendorRequest(request); }
        },
        async (request: LambdaRequest) =>
            controller.handleCreatevendor(request)
    );

export const handleListvendors =
    withApiHandler(
        {
            operation: "listvendors",
        },
        async (request: LambdaRequest) =>
            controller.handleListvendors(request)
    );

export const handleGetvendor =
    withApiHandler(
        {
            operation: "getvendor",
        },
        async (request: LambdaRequest) =>
            controller.handleGetvendor(request)
    );

export const handleGetMyVendor = withApiHandler(
  {
    operation: 'getvendorme',
  },
  async (request: LambdaRequest) => controller.handleGetMyVendor(request),
);

export const handleUpdatevendor =
    withApiHandler(
        {
            operation: "updatevendor",
            validator: (request: LambdaRequest) => { validateUpdateVendorRequest(request); }
        },
        async (request: LambdaRequest) =>
            controller.handleUpdatevendor(request)
    );

export const handleAcceptVendorDetails = withApiHandler(
  {
    operation: 'acceptvendordetails',
    validator: (request: LambdaRequest) => {
      validateAcceptVendorDetailsRequest(request);
    },
  },
  async (request: LambdaRequest) => controller.handleAcceptVendorDetails(request),
);

function routeOf(request: LambdaRequest): string {
  return request.event?.resource ?? request.event?.path ?? '';
}

/**
 * One function serves vendor confirmations: details acceptance and versioned platform
 * terms (GET status, POST acceptance). Routing uses the API Gateway resource template.
 */
export const handleVendorConfirmations = withApiHandler(
  {
    operation: 'vendorconfirmations',
    validator: (request: LambdaRequest) => {
      const resource = routeOf(request);
      if (resource.endsWith('/platform-terms/acceptance')) validateAcceptPlatformTermsRequest(request);
      else if (resource.endsWith('/details-acceptance')) validateAcceptVendorDetailsRequest(request);
    },
  },
  async (request: LambdaRequest) => {
    const resource = routeOf(request);
    if (resource.endsWith('/platform-terms/acceptance')) return controller.handleAcceptPlatformTerms(request);
    if (resource.endsWith('/platform-terms')) return controller.handleGetPlatformTerms(request);
    return controller.handleAcceptVendorDetails(request);
  },
);

export const handleUpdatevendorstatus =
    withApiHandler(
        {
            operation: "updatevendorstatus",
            validator: (request: LambdaRequest) => { validateUpdateVendorStatusRequest(request); }
        },
        async (request: LambdaRequest) =>
            controller.handleUpdatevendorstatus(request)
    );

export const handleUpdatevendoroperationalstatus =
    withApiHandler(
        {
            operation: "updatevendoroperationalstatus",
            validator: (request: LambdaRequest) => { validateUpdateOperationalStatusRequest(request); }
        },
        async (request: LambdaRequest) =>
            controller.handleUpdatevendoroperationalstatus(request)
    );

export const handleApprovevendor = withApiHandler(
  {
    operation: 'approvevendor',
    validator: (request: LambdaRequest) => {
      validateApproveVendorRequest(request);
    },
  },
  async (request: LambdaRequest) => controller.handleApprovevendor(request),
);

export const handleRejectvendor = withApiHandler(
  {
    operation: 'rejectvendor',
    validator: (request: LambdaRequest) => {
      validateRejectVendorRequest(request);
    },
  },
  async (request: LambdaRequest) => controller.handleRejectvendor(request),
);

/**
 * One function serves the administrator review decisions: reject, request changes and the
 * temporary restriction (PUT sets it, DELETE lifts it). The service checks the admin role.
 */
export const handleVendorReviewDecisions = withApiHandler(
  {
    operation: 'vendorreviewdecisions',
    validator: (request: LambdaRequest) => {
      const resource = routeOf(request);
      if (resource.endsWith('/request-changes')) validateRequestVendorChangesRequest(request);
      else if (resource.endsWith('/restriction')) {
        if (request.event?.httpMethod === 'PUT') validateSetVendorRestrictionRequest(request);
      } else validateRejectVendorRequest(request);
    },
  },
  async (request: LambdaRequest) => {
    const resource = routeOf(request);
    if (resource.endsWith('/request-changes')) return controller.handleRequestChanges(request);
    if (resource.endsWith('/restriction')) {
      return request.event?.httpMethod === 'PUT'
        ? controller.handleSetRestriction(request)
        : controller.handleLiftRestriction(request);
    }
    return controller.handleRejectvendor(request);
  },
);

export const handleGetvendorstatushistory = withApiHandler(
  {
    operation: 'getvendorstatushistory',
  },
  async (request: LambdaRequest) =>
    controller.handleGetvendorstatushistory(request),
);
