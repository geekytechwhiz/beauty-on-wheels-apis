import { withApiHandler, createdResponse } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { getCustomerPlanPaymentsService } from '../services/customer-plan-payments.service';
import { getCustomerPlansService } from '../services/customer-plans.service';
import { getPackageVisitsService } from '../services/package-visits.service';

const correlationOf = (request: LambdaRequest) => ({
  correlationId: (request.context as { correlationId?: string } | undefined)?.correlationId,
});

const createPlan = withApiHandler(
  { operation: 'postcustomerplan', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    const data = await getCustomerPlansService().create(request);
    return createdResponse(data, {
      title: 'CUSTOMER_PLAN_CREATED',
      description: 'Customer plan created and awaiting payment',
      severity: 'SUCCESS',
    }, correlationOf(request));
  },
);

const createQuote = withApiHandler(
  { operation: 'postcustomerplanquote', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    const data = await getCustomerPlansService().createQuote(request);
    return createdResponse(data, {
      title: 'CUSTOMER_PLAN_QUOTED',
      description: 'Schedule is available; nothing is reserved until checkout',
      severity: 'SUCCESS',
    }, correlationOf(request));
  },
);

/** One Lambda serves both routes because the stack is close to CloudFormation's 500-resource limit. */
export const handlePostCustomerPlan: typeof createPlan = (event, context) =>
  ((event as { resource?: unknown }).resource === '/customer-plans/quotes' ? createQuote : createPlan)(event, context);

export const handleListCustomerPlans = withApiHandler(
  { operation: 'getcustomerplans' },
  async (request: LambdaRequest) => getCustomerPlansService().list(request),
);

export const handleListAdminCustomerPlans = withApiHandler(
  { operation: 'getadmincustomerplans' },
  async (request: LambdaRequest) => getCustomerPlansService().listAdmin(request),
);

const getPlan = withApiHandler(
  { operation: 'getcustomerplan' },
  async (request: LambdaRequest) => getCustomerPlansService().get(request),
);

const disableAutoRenew = withApiHandler(
  { operation: 'disableplanautorenew' },
  async (request: LambdaRequest) => getCustomerPlansService().disableAutoRenew(request),
);

const updatePlan = withApiHandler(
  { operation: 'updatecustomerplan' },
  async (request: LambdaRequest) => getCustomerPlansService().update(request),
);

/** Shares one Lambda for the same reason as plan creation. */
export const handleGetCustomerPlan: typeof getPlan = (event, context) => {
  const { resource, httpMethod } = event as { resource?: unknown; httpMethod?: unknown };
  if (resource === '/customer-plans/{planId}/auto-renew/disable') return disableAutoRenew(event, context);
  return (httpMethod === 'PATCH' ? updatePlan : getPlan)(event, context);
};

export const handlePostPlanPayment = withApiHandler(
  { operation: 'postcustomerplanpayment', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    const data = await getCustomerPlanPaymentsService().initiate(request);
    return createdResponse(data, {
      title: 'PAYMENT_INITIATED',
      description: 'Payment initiated for customer plan',
      severity: 'SUCCESS',
    }, correlationOf(request));
  },
);

export const handleGetPlanPayment = withApiHandler(
  { operation: 'getcustomerplanpayment' },
  async (request: LambdaRequest) => getCustomerPlanPaymentsService().getPayment(request),
);

export const handleSandboxCompletePlanPayment = withApiHandler(
  { operation: 'sandboxcompleteplanpayment' },
  async (request: LambdaRequest) => getCustomerPlanPaymentsService().sandboxComplete(request),
);

export const handleConfirmPlanPayment = withApiHandler(
  { operation: 'confirmcustomerplanpayment' },
  async (request: LambdaRequest) => getCustomerPlanPaymentsService().confirmProviderPayment(request),
);

export const handleListPlanVisits = withApiHandler(
  { operation: 'listplanvisits' },
  async (request: LambdaRequest) => getPackageVisitsService().list(request),
);

export const handleGetPlanVisit = withApiHandler(
  { operation: 'getplanvisit' },
  async (request: LambdaRequest) => getPackageVisitsService().get(request),
);

export const handleGetPlanVisitProof = withApiHandler(
  { operation: 'getplanvisitproof' },
  async (request: LambdaRequest) => getPackageVisitsService().proof(request),
);

export const handleSchedulePlanVisit = withApiHandler(
  { operation: 'scheduleplanvisit', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    const data = await getPackageVisitsService().schedule(request);
    return createdResponse(data, {
      title: 'VISIT_SCHEDULED',
      description: 'Package visit scheduled and capacity reserved',
      severity: 'SUCCESS',
    }, correlationOf(request));
  },
);

export const handleReschedulePlanVisit = withApiHandler(
  { operation: 'rescheduleplanvisit' },
  async (request: LambdaRequest) => getPackageVisitsService().reschedule(request),
);

export const handleCancelPlanVisit = withApiHandler(
  { operation: 'cancelplanvisit' },
  async (request: LambdaRequest) => getPackageVisitsService().cancel(request),
);

export const handleBlockPlanVisit = withApiHandler(
  { operation: 'blockplanvisit' },
  async (request: LambdaRequest) => getPackageVisitsService().block(request),
);

export const handleUnblockPlanVisit = withApiHandler(
  { operation: 'unblockplanvisit' },
  async (request: LambdaRequest) => getPackageVisitsService().unblock(request),
);

export const handleStartPlanVisit = withApiHandler(
  { operation: 'startplanvisit' },
  async (request: LambdaRequest) => getPackageVisitsService().start(request),
);

export const handleCompletePlanVisit = withApiHandler(
  { operation: 'completeplanvisit' },
  async (request: LambdaRequest) => getPackageVisitsService().complete(request),
);

export const handleConfirmPlanVisitSchedules = withApiHandler(
  { operation: 'confirmplanvisitschedules', useLegacyResponseFormat: true },
  async (request: LambdaRequest) => {
    const data = await getPackageVisitsService().confirmSchedules(request);
    return createdResponse(data, {
      title: 'VISIT_SCHEDULES_CONFIRMED',
      description: data.failed.length > 0
        ? 'Some package visits could not be scheduled'
        : 'Package visit schedules confirmed',
      severity: data.failed.length > 0 ? 'WARNING' : 'SUCCESS',
    }, correlationOf(request));
  },
);
