import { LambdaRequest, ValidationError } from '@api-hub/utils';

import { headerValue } from '../auth/access';
import {
  AuthorizedStaffVisit,
  STAFF_VISIT_ACTION,
  StaffVisitAccessDeps,
  authorizeStaffVisitAction,
} from '../auth/staff-visit-access';
import { activeStaff } from '../domain/crew-assignment';
import { getSchedulingCrewGateway } from '../integrations/scheduling-crews.client';
import { getOperationalAccessGateway } from '../integrations/vendor.client';
import { getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import { parseCompleteVisitBody } from '../schemas/visit-completion.schema';
import { PackageVisitResponse } from '../types/package-visit.types';
import { PackageVisitsService, getPackageVisitsService } from './package-visits.service';

export interface StaffVisitActionResult {
  visitId: string;
  status: PackageVisitResponse['status'];
  startedAt?: string;
  completedAt?: string;
  missedAt?: string;
  entitlementConsumed: boolean;
  validationStatus?: PackageVisitResponse['validationStatus'];
  payoutEligible?: boolean;
  idempotent: boolean;
}

/**
 * Start, complete and miss for the signed-in crew member, by visit id alone.
 *
 * Vendor, staff and crew come from Vendor Service membership and the stored visit
 * (`authorizeStaffVisitAction`), never from the body. The clock is the server's.
 */
export class StaffVisitActionsService {
  constructor(
    private readonly deps: StaffVisitAccessDeps = {
      vendors: getOperationalAccessGateway(),
      crews: getSchedulingCrewGateway(),
      plans: getCustomerPlansRepository(),
    },
    private readonly visits: Pick<PackageVisitsService, 'applyStart' | 'applyComplete' | 'applyMiss'> = getPackageVisitsService(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async start(request: LambdaRequest): Promise<StaffVisitActionResult> {
    const { plan, visit, staffId, crew } = await this.authorize(request, STAFF_VISIT_ACTION.START);
    const team = { activeStaffIds: new Set(activeStaff(crew).map((member) => member.staffId)) };
    return toActionResult(await this.visits.applyStart(plan, visit, staffId, this.now().toISOString(), team));
  }

  /** Needs an Idempotency-Key and a fully ticked checklist. Consumes one entitlement, once. */
  async complete(request: LambdaRequest): Promise<StaffVisitActionResult> {
    const key = headerValue(request, 'Idempotency-Key');
    if (!key || key.length > 128) throw new ValidationError('Idempotency-Key header is required');
    const input = parseCompleteVisitBody(request.body);
    const { plan, visit, staffId, userId } = await this.authorize(request, STAFF_VISIT_ACTION.COMPLETE);
    return toActionResult(await this.visits.applyComplete(plan, visit, staffId, this.now().toISOString(), input, userId));
  }

  /** Only after the visit window has ended. Does not consume an entitlement. */
  async miss(request: LambdaRequest): Promise<StaffVisitActionResult> {
    const { plan, visit, staffId } = await this.authorize(request, STAFF_VISIT_ACTION.MISS);
    return toActionResult(await this.visits.applyMiss(plan, visit, staffId, this.now()));
  }

  private authorize(request: LambdaRequest, action: Parameters<typeof authorizeStaffVisitAction>[2]): Promise<AuthorizedStaffVisit> {
    return authorizeStaffVisitAction(this.deps, request, action);
  }
}

function toActionResult({ response, idempotent }: { response: PackageVisitResponse; idempotent: boolean }): StaffVisitActionResult {
  return {
    visitId: response.visitId,
    status: response.status,
    ...(response.startedAt ? { startedAt: response.startedAt } : {}),
    ...(response.completedAt ? { completedAt: response.completedAt } : {}),
    ...(response.missedAt ? { missedAt: response.missedAt } : {}),
    entitlementConsumed: response.entitlementConsumed,
    ...(response.validationStatus ? { validationStatus: response.validationStatus } : {}),
    ...(response.payoutEligible !== undefined ? { payoutEligible: response.payoutEligible } : {}),
    idempotent,
  };
}

let service: StaffVisitActionsService | undefined;

export function getStaffVisitActionsService(): StaffVisitActionsService {
  service ??= new StaffVisitActionsService();
  return service;
}
