import { LambdaRequest, NotFoundError } from '@api-hub/utils';

import { validateProposalFeasibilityRequest } from '../schemas/capacity-proposals.schema';
import { getCapacityProposalsService } from '../services/capacity-proposals.service';
import { getWorkforceService } from '../services/workforce.service';
import { withVendorApiHandler } from './with-vendor-handler';

type Operation = (request: LambdaRequest) => Promise<unknown>;

const workforce = () => getWorkforceService();
const proposals = () => getCapacityProposalsService();

/** Keyed by API Gateway method and resource template. Every key has an http event in serverless.yml. */
export const WORKFORCE_ROUTES: Record<string, Operation> = {
  'GET /vendors/{vendorId}/workforce-settings': (request) => workforce().getSettings(request),
  'PUT /vendors/{vendorId}/workforce-settings': (request) => workforce().updateSettings(request),
  'GET /vendors/{vendorId}/workforce-summary': (request) => workforce().getSummary(request),
  'GET /vendors/{vendorId}/workforce-changes': (request) => workforce().listChanges(request),
  'POST /vendors/{vendorId}/crews/{crewId}/members': (request) => workforce().addMember(request),
  'PATCH /vendors/{vendorId}/crews/{crewId}/members/{staffId}': (request) => workforce().updateMember(request),
  'PUT /vendors/{vendorId}/staff/{staffId}/work-schedule': (request) => workforce().updateStaffSchedule(request),
  'GET /vendors/{vendorId}/team-coverages': (request) => workforce().listCoverages(request),
  'POST /vendors/{vendorId}/team-coverages': (request) => workforce().createCoverage(request),
  'POST /vendors/{vendorId}/team-coverages/validate': (request) => workforce().validateCoverage(request),
  'GET /vendors/{vendorId}/team-coverages/{coverageId}': (request) => workforce().getCoverage(request),
  'PATCH /vendors/{vendorId}/team-coverages/{coverageId}': (request) => workforce().updateCoverage(request),
  'POST /vendors/{vendorId}/team-coverages/{coverageId}/actions/{action}': (request) => workforce().coverageAction(request),
  'GET /communities/{communityId}/team-coverages': (request) => workforce().listCommunityCoverages(request),
  'POST /capacity-proposals/feasibility': (request) => {
    validateProposalFeasibilityRequest(request);
    return proposals().previewproposalfeasibility(request);
  },
  'GET /vendors/{vendorId}/capacity-proposals/{proposalId}/feasibility': (request) =>
    proposals().getvendorproposalfeasibility(request),
};

/** One function serves all workforce routes: the stack is close to its CloudFormation resource limit. */
export const handleWorkforce = withVendorApiHandler(
  { operation: 'workforce' },
  async (request: LambdaRequest) => {
    const event = request.event as { httpMethod?: string; resource?: string };
    const operation = WORKFORCE_ROUTES[`${event.httpMethod} ${event.resource}`];
    if (!operation) throw new NotFoundError('Route not found');
    return operation(request);
  },
);
