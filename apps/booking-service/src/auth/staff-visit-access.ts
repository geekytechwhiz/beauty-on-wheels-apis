import { LambdaRequest, UnauthorizedError } from '@api-hub/utils';
import { createLogger } from '@api-hub/observability';

import { SchedulingCrew } from '../domain/crew-assignment';
import { BookingError } from '../errors';
import { OperationalAccessGateway } from '../integrations/vendor.client';
import { SchedulingCrewGateway } from '../integrations/scheduling-crews.client';
import { CustomerPlansRepository } from '../repositories/customer-plans.repository';
import { CHECKOUT_METRIC, recordCheckoutMetric } from '../services/checkout-metrics';
import { CustomerPlanRecord } from '../types/customer-plan.types';
import { PackageVisitRecord } from '../types/package-visit.types';
import { callerUserId } from './admin';

const logger = createLogger({ service: 'staff-visit-access', redactPII: true });

export const STAFF_VISIT_ACTION = {
  START: 'start',
  COMPLETE: 'complete',
  MISS: 'miss',
} as const;
export type StaffVisitAction = (typeof STAFF_VISIT_ACTION)[keyof typeof STAFF_VISIT_ACTION];

/** Stable denial codes returned to staff clients. */
export const STAFF_VISIT_DENIAL = {
  STAFF_ACCESS_REQUIRED: 'STAFF_ACCESS_REQUIRED',
  VISIT_NOT_FOUND: 'VISIT_NOT_FOUND',
  VISIT_UNASSIGNED: 'VISIT_UNASSIGNED',
  CREW_MEMBERSHIP_REQUIRED: 'CREW_MEMBERSHIP_REQUIRED',
  CREW_ASSIGNMENT_CHANGED: 'CREW_ASSIGNMENT_CHANGED',
} as const;

/**
 * Everything a staff visit mutation needs, resolved from server-side records only.
 * `visit` is the exact row authorization was evaluated against; writes must be
 * conditioned on `visit.version` so a reassignment after this check fails the write.
 */
export interface AuthorizedStaffVisit {
  userId: string;
  vendorId: string;
  staffId: string;
  crewId: string;
  crew: SchedulingCrew;
  visit: PackageVisitRecord;
  plan: CustomerPlanRecord;
}

export interface StaffVisitAccessDeps {
  vendors: OperationalAccessGateway;
  crews: SchedulingCrewGateway;
  plans: Pick<CustomerPlansRepository, 'getVisitById' | 'getPlan'>;
}

const ACTIVE = 'ACTIVE';

function isActive(status: string | undefined): boolean {
  return status?.trim().toUpperCase() === ACTIVE;
}

function deny(
  code: keyof typeof STAFF_VISIT_DENIAL,
  message: string,
  statusCode: number,
  context: Record<string, unknown>,
): BookingError {
  recordCheckoutMetric(CHECKOUT_METRIC.STAFF_AUTHORIZATION_DENIED);
  logger.warn({ event: 'staff_visit_authorization_denied', reason: code, ...context });
  return new BookingError(STAFF_VISIT_DENIAL[code], message, statusCode, code === 'CREW_ASSIGNMENT_CHANGED' ? 'crewId' : 'visitId', false);
}

/**
 * Authorizes a staff member to start, complete or miss a plan visit.
 *
 * Identity, vendor, staff and crew all come from Vendor Service membership and the
 * stored visit. A crewId, vendorId or staffId in the body never widens access; a
 * body crewId that differs from the stored assignment is refused as stale.
 * A Vendor Service failure surfaces as 502 DEPENDENCY_UNAVAILABLE, never as a denial
 * and never as an allow.
 */
export async function authorizeStaffVisitAction(
  deps: StaffVisitAccessDeps,
  request: LambdaRequest,
  action: StaffVisitAction,
): Promise<AuthorizedStaffVisit> {
  const userId = callerUserId(request);
  if (!userId) throw new UnauthorizedError('Unauthorized');
  const visitId = request.pathParameters?.visitId?.trim() ?? '';
  if (!visitId) throw new BookingError('VALIDATION_ERROR', 'visitId is required', 400, 'visitId', false);

  let access;
  try {
    access = await deps.vendors.getOperationalAccess(userId);
  } catch (error) {
    recordCheckoutMetric(CHECKOUT_METRIC.MEMBERSHIP_RESOLUTION_FAILED);
    logger.error({ event: 'staff_visit_membership_resolution_failed', action, visitId, reason: error instanceof Error ? error.message : 'unknown' });
    throw error;
  }
  if (access.role !== 'staff' || !access.active || !access.vendorId || !access.staffId) {
    throw deny('STAFF_ACCESS_REQUIRED', 'Active vendor staff membership is required', 403, { action, visitId, role: access.role, active: access.active });
  }
  const { vendorId, staffId } = access;

  const visit = await deps.plans.getVisitById(visitId);
  // Another vendor's visit is reported as missing so visit ids cannot be probed.
  if (!visit || visit.vendorId !== vendorId) {
    if (visit) logger.warn({ event: 'staff_visit_authorization_denied', reason: 'crossVendorVisit', action, visitId, vendorId, staffId });
    if (visit) recordCheckoutMetric(CHECKOUT_METRIC.STAFF_AUTHORIZATION_DENIED);
    throw new BookingError(STAFF_VISIT_DENIAL.VISIT_NOT_FOUND, 'Visit not found', 404, 'visitId', false);
  }
  const crewId = visit.crewAssignment?.crewId?.trim();
  if (!crewId) {
    throw deny('VISIT_UNASSIGNED', 'This visit is not assigned to a crew', 409, { action, visitId, vendorId, staffId });
  }

  const requested = bodyCrewId(request.body);
  if (requested && requested !== crewId) {
    throw deny('CREW_ASSIGNMENT_CHANGED', 'The visit is assigned to a different crew; reload your work list', 409, { action, visitId, vendorId, staffId });
  }

  const roster = await deps.crews.listCrews(vendorId);
  const crew = roster.find((item) => item.crewId === crewId);
  const member = crew?.staff.find((item) => item.staffId === staffId);
  if (!crew || crew.vendorId !== vendorId || !isActive(crew.status) || !member || !isActive(member.status)) {
    throw deny('CREW_MEMBERSHIP_REQUIRED', 'You are not an active member of the crew assigned to this visit', 403, {
      action,
      visitId,
      vendorId,
      staffId,
      crewId,
      crewFound: Boolean(crew),
      crewActive: isActive(crew?.status),
      memberActive: isActive(member?.status),
    });
  }

  const plan = await deps.plans.getPlan(visit.planId);
  if (!plan || plan.planId !== visit.planId || plan.vendorId !== vendorId) {
    throw new BookingError(STAFF_VISIT_DENIAL.VISIT_NOT_FOUND, 'Visit not found', 404, 'visitId', false);
  }
  return { userId, vendorId, staffId, crewId, crew, visit, plan };
}

function bodyCrewId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const raw = (body as Record<string, unknown>).crewId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}
