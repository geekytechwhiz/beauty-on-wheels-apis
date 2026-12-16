import { ForbiddenError, LambdaRequest, NotFoundError, UnauthorizedError, ValidationError } from '@api-hub/utils';
import { createChildLogger, createLogger } from '@api-hub/observability';

import {
  CommunityLabel,
  STAFF_WORK_VISIT_CAP,
  StaffAssignedWork,
  assignedToCrews,
  eligibleCrews,
  emptyStaffWork,
  pageStaffWork,
  parseStaffWorkQuery,
  staffDates,
  staffMember,
} from '../domain/staff-assigned-work';
import { enrichVisitFromPlan } from '../domain/package-visit';
import { BookingError } from '../errors';
import { requestQuery } from '../http/request-query';
import {
  CommunityDirectoryGateway,
  getCommunityDirectoryGateway,
} from '../integrations/community-directory.client';
import {
  OperationalAccessGateway,
  getOperationalAccessGateway,
} from '../integrations/vendor.client';
import {
  SchedulingCrewGateway,
  getSchedulingCrewGateway,
} from '../integrations/scheduling-crews.client';
import {
  CustomerPlansRepository,
  getCustomerPlansRepository,
} from '../repositories/customer-plans.repository';
import { headerValue } from '../auth/access';
import { parseCompleteVisitBody } from '../schemas/visit-completion.schema';
import { CustomerPlanRecord } from '../types/customer-plan.types';
import { PackageVisitRecord, PackageVisitResponse } from '../types/package-visit.types';
import { PackageVisitsService, getPackageVisitsService } from './package-visits.service';

const baseLogger = createLogger({ service: 'staff-assigned-work', redactPII: true });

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

function userIdOf(request: LambdaRequest): string | undefined {
  const authUser = request.context.authContext?.userId?.trim();
  if (authUser) return authUser;
  const contextUser = request.context.userContext?.userId?.trim();
  return contextUser || undefined;
}

function clockMissing(visit: PackageVisitRecord): boolean {
  const snapshot = visit.visitWindowSnapshot;
  if (snapshot?.allDay) return false;
  return !snapshot?.startTime || !snapshot?.endTime;
}

/**
 * Staff work is read from the vendor/date visit index and filtered to the
 * caller's active crews. There is no crew-date index.
 *
 * If daily volume outgrows a full vendor/date read, add a GSI with
 * PK `CREW#<crewId>` and SK `DATE#<yyyy-mm-dd>#VISIT#<visitId>`, maintained
 * when crewAssignment is written or cleared. Existing visits would need a
 * backfill from PackageVisit rows. That index is not created for the Kochi MVP.
 */
export class StaffAssignedWorkService {
  private readonly logger = createChildLogger(baseLogger, { service: 'StaffAssignedWorkService' });

  constructor(
    private readonly plans: CustomerPlansRepository = getCustomerPlansRepository(),
    private readonly vendors: OperationalAccessGateway = getOperationalAccessGateway(),
    private readonly crews: SchedulingCrewGateway = getSchedulingCrewGateway(),
    private readonly now: () => Date = () => new Date(),
    private readonly visits?: PackageVisitsService,
    private readonly communities: CommunityDirectoryGateway = getCommunityDirectoryGateway(),
  ) {}

  async list(request: LambdaRequest): Promise<StaffAssignedWork> {
    const userId = userIdOf(request);
    if (!userId) throw new UnauthorizedError('Unauthorized');
    const access = await this.vendors.getOperationalAccess(userId);
    if (access.role !== 'staff' || !access.active || !access.vendorId || !access.staffId) {
      throw new ForbiddenError('Not authorized to view assigned work');
    }
    const query = parseStaffWorkQuery(requestQuery(request), this.now());
    const roster = await this.crews.listCrews(access.vendorId);
    const staff = staffMember(roster, access.staffId);
    const mine = eligibleCrews(roster, access.vendorId, access.staffId);
    if (mine.length === 0) {
      this.logger.info({
        event: 'staff_assigned_work_empty',
        vendorId: access.vendorId,
        staffId: access.staffId,
        reason: 'noCrewAssignment',
      });
      return emptyStaffWork(staff, query);
    }

    // A multi-day commitment is returned for every day it covers; keep one row per visit.
    const loaded = new Map<string, PackageVisitRecord>();
    for (const date of staffDates(query)) {
      for (const visit of await this.plans.listVendorVisitsForDate(access.vendorId, date)) {
        loaded.set(visit.visitId, visit);
      }
      if (loaded.size > STAFF_WORK_VISIT_CAP) {
        throw new BookingError(
          'SUMMARY_TOO_LARGE',
          'Narrow the date range. Assigned-work totals are not returned for a partial read.',
          409,
          'toDate',
          false,
        );
      }
    }
    const crewIds = new Set(mine.map((crew) => crew.crewId));
    const vendorDayVisits = [...loaded.values()];
    const rosterCrewIds = new Set(roster.map((crew) => crew.crewId));
    for (const visit of vendorDayVisits) {
      const assignedCrewId = visit.crewAssignment?.crewId?.trim();
      if (!assignedCrewId) continue;
      if (!rosterCrewIds.has(assignedCrewId)) {
        this.logger.warn({
          event: 'staff_assigned_work_ambiguous_crew',
          vendorId: access.vendorId,
          staffId: access.staffId,
          visitId: visit.visitId,
          crewId: assignedCrewId,
          reason: 'crewMissingFromVendorRoster',
        });
      }
    }
    const assigned = assignedToCrews(vendorDayVisits, access.vendorId, crewIds, query);
    if (vendorDayVisits.length > 0 && assigned.length === 0) {
      this.logger.info({
        event: 'staff_assigned_work_empty',
        vendorId: access.vendorId,
        staffId: access.staffId,
        reason: 'noMatchingCrewAssignment',
        vendorVisitCount: vendorDayVisits.length,
        eligibleCrewCount: mine.length,
        fromDate: query.fromDate,
        toDate: query.toDate,
      });
    }
    const enriched = await this.enrich(assigned);
    const page = pageStaffWork({
      staff,
      crews: mine,
      visits: enriched,
      communities: await this.communityLabels(enriched),
      query,
    });
    this.logger.info({
      event: 'staff_assigned_work_listed',
      vendorId: access.vendorId,
      staffId: access.staffId,
      crewCount: mine.length,
      fromDate: query.fromDate,
      toDate: query.toDate,
      count: page.metrics.assigned,
    });
    return page;
  }

  /**
   * SCHEDULED → IN_PROGRESS. Actor is the crew assigned to the visit, unless the body names one.
   * Cross-service staff/crew membership checks are skipped for now.
   */
  async start(request: LambdaRequest): Promise<StaffVisitActionResult> {
    const assigned = await this.requireAssigned(request);
    const crewId = actingCrewId(request.body, assigned.visit);
    const result = await this.packageVisits().applyStart(
      assigned.plan,
      assigned.visit,
      crewId,
      this.now().toISOString(),
    );
    return toActionResult(result.response, result.idempotent);
  }

  /**
   * IN_PROGRESS → COMPLETED. Idempotency-Key and checklist body are required.
   * Actor is the crew assigned to the visit, unless the body names one.
   * Entitlement is consumed once. Refused while a blocking issue is linked to the visit.
   * Cross-service staff/crew membership checks are skipped for now.
   */
  async complete(request: LambdaRequest): Promise<StaffVisitActionResult> {
    const assigned = await this.requireAssigned(request);
    requireIdempotency(request);
    const crewId = actingCrewId(request.body, assigned.visit);
    const input = parseCompleteVisitBody(request.body);
    const result = await this.packageVisits().applyComplete(
      assigned.plan,
      assigned.visit,
      crewId,
      this.now().toISOString(),
      input,
      userIdOf(request),
    );
    return toActionResult(result.response, result.idempotent);
  }

  /**
   * SCHEDULED → MISSED only after the stored window ends on the server clock.
   * Does not consume entitlement and does not accept a client time.
   */
  async miss(request: LambdaRequest): Promise<StaffVisitActionResult> {
    const assigned = await this.requireAssigned(request);
    const result = await this.packageVisits().applyMiss(assigned.plan, assigned.visit, this.now());
    return toActionResult(result.response, result.idempotent);
  }

  private packageVisits(): PackageVisitsService {
    return this?.visits ?? getPackageVisitsService();
  }

  /**
   * Loads the visit/plan for a staff action. Staff/crew membership and
   * operational-access checks are deferred.
   */
  private async requireAssigned(request: LambdaRequest): Promise<{
    plan: CustomerPlanRecord;
    visit: PackageVisitRecord;
  }> {
    const userId = userIdOf(request);
    if (!userId) throw new UnauthorizedError('Unauthorized');
    const visitId = request.pathParameters?.visitId?.trim() ?? '';
    if (!visitId) throw new ValidationError('visitId is required');
    const visit = await this.plans.getVisitById(visitId);
    if (!visit) throw new NotFoundError('Visit not found');
    const plan = await this.plans.getPlan(visit.planId);
    if (!plan || plan.planId !== visit.planId) {
      throw new NotFoundError('Visit not found');
    }
    return { plan, visit };
  }

  /** Names are labels. The work list is still returned when the directory cannot be read. */
  private async communityLabels(visits: readonly PackageVisitRecord[]): Promise<CommunityLabel[]> {
    const ids = [...new Set(visits.flatMap((visit) => (visit.communityId ? [visit.communityId] : [])))];
    if (ids.length === 0) return [];
    try {
      return await this.communities.listCommunities(ids);
    } catch (error) {
      this.logger.warn({
        event: 'staff_assigned_work_community_names_unavailable',
        communityCount: ids.length,
        reason: error instanceof Error ? error.message : 'unknown',
      });
      return [];
    }
  }

  private async enrich(visits: PackageVisitRecord[]): Promise<PackageVisitRecord[]> {
    const cache = new Map<string, CustomerPlanRecord | null>();
    const planIds = [...new Set(visits.filter((visit) => (
      clockMissing(visit)
      || !visit.communityId
      || !visit.registrationNumber
      || !visit.vehicleDisplayName
      || !visit.parkingBay
    )).map((visit) => visit.planId))];
    await Promise.all(planIds.filter((planId) => !cache.has(planId)).map(async (planId) => {
      cache.set(planId, await this.plans.getPlan(planId));
    }));
    return visits.map((visit) => enrichVisitFromPlan(visit, cache.get(visit.planId)));
  }
}

let service: StaffAssignedWorkService;

function toActionResult(visit: PackageVisitResponse, idempotent: boolean): StaffVisitActionResult {
  return {
    visitId: visit.visitId,
    status: visit.status,
    ...(visit.startedAt ? { startedAt: visit.startedAt } : {}),
    ...(visit.completedAt ? { completedAt: visit.completedAt } : {}),
    ...(visit.missedAt ? { missedAt: visit.missedAt } : {}),
    entitlementConsumed: visit.entitlementConsumed,
    ...(visit.validationStatus ? { validationStatus: visit.validationStatus } : {}),
    ...(visit.payoutEligible !== undefined ? { payoutEligible: visit.payoutEligible } : {}),
    idempotent,
  };
}

function requireIdempotency(request: LambdaRequest): string {
  const key = headerValue(request, 'Idempotency-Key');
  if (!key || key.length > 128) throw new ValidationError('Idempotency-Key header is required');
  return key;
}

/**
 * Crew recorded as the actor. The mobile app sends no crewId, so the crew assigned
 * to the visit is used. A crewId in the body still wins for existing callers.
 */
function actingCrewId(body: unknown, visit: PackageVisitRecord): string {
  const raw = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).crewId
    : undefined;
  const crewId = (typeof raw === 'string' ? raw.trim() : '') || visit.crewAssignment?.crewId;
  if (!crewId) throw new ValidationError('crewId is required because no crew is assigned to this visit');
  return crewId;
}

export function getStaffAssignedWorkService(): StaffAssignedWorkService {
  if (!service) service = new StaffAssignedWorkService();
  return service;
}
