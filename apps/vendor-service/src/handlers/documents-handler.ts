import { withVendorApiHandler } from "./with-vendor-handler";
import { LambdaRequest } from '@api-hub/utils';

import { getDocumentsController } from '../controllers/documents.controller';
import { validateCreateDocumentRequest } from '../schemas/documents.schema';

const controller = getDocumentsController();

export const handleListvendordocuments = withVendorApiHandler(
  { operation: 'listvendordocuments' },
  async (request: LambdaRequest) => controller.handleListvendordocuments(request),
);

export const handleCreatevendordocumentuploadurl = withVendorApiHandler(
  {
    operation: 'createvendordocumentuploadurl',
    validator: (request: LambdaRequest) => {
      validateCreateDocumentRequest(request);
    },
  },
  async (request: LambdaRequest) =>
    controller.handleCreatevendordocumentuploadurl(request),
);

export const handleCompletevendordocumentupload = withVendorApiHandler(
  { operation: 'completevendordocumentupload' },
  async (request: LambdaRequest) =>
    controller.handleCompletevendordocumentupload(request),
);

export const handleDeletevendordocument = withVendorApiHandler(
  { operation: 'deletevendordocument' },
  async (request: LambdaRequest) =>
    controller.handleDeletevendordocument(request),
);
