import {
  BusinessRuleError,
  ConditionalWriteConflictError,
  ConflictError,
  ForbiddenError,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';
import { createChildLogger, createLogger } from '@api-hub/observability';

import { headerValue } from '../auth/access';
import {
  assertNoPendingTransfer,
  assertV2CommitmentUnchanged,
  assertVisitDeliverable,
} from '../domain/v2-visit-rules';
import { windowElapsed } from '../domain/visit-window';
import { assertWindowVisitMovable, isWindowVisit, movedTo, rescheduleDates, type RescheduleOption } from '../domain/visit-reschedule';
import { isRolling, occurrencesOf, planProgress } from '../domain/visit-generation';
import { STAFF_VISIT_ACTION, StaffVisitAction, authorizeStaffVisitAction } from '../auth/staff-visit-access';
import {
  VisitActor,
  assertCustomerOrVendorForPlan,
  assertVendorManager,
  assertVendorStaffForPlan,
  resolveVisitActor,
} from '../auth/visit-access';
import {
  appendScheduleHistory,
  assertSchedulePayload,
  assertVisitTransition,
  computeVisitProgress,
  earliestConfirmedServiceDate,
  operationalSnapshot,
  toVisitResponse,
  validityEndsAt,
  withoutCrewAssignment,
} from '../domain/package-visit';
import {
  CompletionSubmission,
  assertEvidenceKeysBelongToVisit,
  assertReplayMatches,
  buildCompletionEvidence,
  completionPhotos,
} from '../domain/visit-completion';
import { activeStaff, buildAssignmentHistoryEntry } from '../domain/crew-assignment';
import { DEFAULT_CREW_ACTOR } from '../domain/crew-day-capacity';
import { packageVisitEventsEnabled } from '../configs/visit-review.config';
import { visitCompletedOutbox, visitLifecycleOutbox } from '../domain/visit-events';
import { planTimezone } from '../domain/plan-renewal';
import { VISIT_QUEUE_STATE, assertClaimDue, effectiveClaims, queueState, withClaim } from '../domain/visit-claims';
import { BookingError } from '../errors';
import { requestQuery } from '../http/request-query';
import { CapacityReservationGateway, getCapacityReservationGateway } from '../integrations/capacity-reservation.client';
import { AvailabilityGateway, getAvailabilityGateway } from '../integrations/availability.client';
import { VendorGateway, getVendorGateway } from '../integrations/vendor.client';
import { SchedulingCrewGateway, getSchedulingCrewGateway } from '../integrations/scheduling-crews.client';
import { visitSlotUnits } from '../domain/ops-supply-demand';
import { BookingsMapper } from '../mappers/bookings.mapper';
import {
  BookingsRepository,
  getBookingsRepository,
} from '../repositories/bookings.repository';
import {
  CustomerPlansRepository,
  getCustomerPlansRepository,
} from '../repositories/customer-plans.repository';
import {
  VendorIssuesRepository,
  getVendorIssuesRepository,
} from '../repositories/vendor-issues.repository';
import { parseCompleteVisitBody } from '../schemas/visit-completion.schema';
import { OperationalAccessGateway, getOperationalAccessGateway } from '../integrations/vendor.client';
import {
  EvidenceStorage,
  getEvidenceStorage,
  storageNotConfigured,
} from '../storage/evidence-storage';
import { SignedEvidencePhoto, signEvidencePhotos } from '../storage/evidence-photos';
import { CustomerPlanRecord } from '../types/customer-plan.types';
import {
  PACKAGE_SCHEDULE_STATE,
  VISIT_ASSIGNMENT_EVENT,
  VisitAssignmentEvent,
  PACKAGE_VISIT_STATUS,
  PAYMENT_ELIGIBILITY,
  ProjectedOccurrence,
  VISIT_VALIDATION_STATUS,
  PackageVisitListPage,
  PackageVisitRecord,
  PackageVisitResponse,
  CustomerPackageVisitResponse,
  PackageVisitSchedule,
} from '../types/package-visit.types';
import { DefaultCrewService } from './default-crew.service';

const baseLogger = createLogger({ service: 'package-visits-service', redactPII: true });

export class PackageVisitsService {
  private readonly logger = createChildLogger(baseLogger, { service: 'PackageVisitsService' });

  constructor(
    private readonly plans: CustomerPlansRepository = getCustomerPlansRepository(),
    private readonly availability: AvailabilityGateway = getAvailabilityGateway(),
    private readonly vendors: VendorGateway = getVendorGateway(),
    private readonly issues: Pick<VendorIssuesRepository, 'listBlockingVisitIssues'> = getVendorIssuesRepository(),
    private readonly evidence: () => EvidenceStorage = getEvidenceStorage,
    private readonly bookings: Pick<
      BookingsRepository,
      'getBookingDetailsItem' | 'updateBooking'
    > = getBookingsRepository(),
    private readonly crews: SchedulingCrewGateway = getSchedulingCrewGateway(),
    private readonly access: () => OperationalAccessGateway = getOperationalAccessGateway,
    private readonly capacity: () => Pick<CapacityReservationGateway, 'listAllocations'> = getCapacityReservationGateway,
    private readonly defaultCrews: () => Pick<DefaultCrewService, 'assign' | 'place'> = () => new DefaultCrewService(this.plans),
  ) {}

  async list(request: LambdaRequest): Promise<PackageVisitListPage> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const plan = await this.requirePlanAccess(planId, actor);
    const query = request.queryStringParameters;
    const limit = Math.min(Math.max(Number(query?.limit ?? 50) || 50, 1), 100);
    const cursor = decodeCursor(query?.cursor);
    const page = await this.plans.listVisitsPage(plan.planId, {
      limit,
      ...(cursor ? { exclusiveStartKey: cursor } : {}),
    });
    const projected = query?.includeProjected === 'true' && !page.lastEvaluatedKey
      ? await this.projectedOccurrences(plan)
      : undefined;
    return {
      items: await Promise.all(page.items.map((visit) => this.customerVisitResponse(visit, actor))),
      ...(projected ? { projected } : {}),
      hasMore: Boolean(page.lastEvaluatedKey),
      ...(page.lastEvaluatedKey
        ? { nextCursor: Buffer.from(JSON.stringify(page.lastEvaluatedKey)).toString('base64url') }
        : {}),
    };
  }

  async get(request: LambdaRequest): Promise<PackageVisitResponse | CustomerPackageVisitResponse> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const visitId = pathParam(request, 'visitId');
    const plan = await this.requirePlanAccess(planId, actor);
    const visit = await this.requireVisit(plan.planId, visitId);
    const response = await this.customerVisitResponse(visit, actor);
    if (requestQuery(request).include !== 'rescheduleOptions') return response;
    return { ...response, rescheduleOptions: await this.rescheduleOptions(plan, visit) };
  }

  /** Days this wash can move to, each with a crew that still has room. Empty when it cannot move. */
  private async rescheduleOptions(plan: CustomerPlanRecord, visit: PackageVisitRecord): Promise<RescheduleOption[]> {
    const now = new Date();
    if (!isWindowVisit(visit) || plan.paymentStatus !== 'PAID') return [];
    assertWindowVisitMovable(visit, now);
    const dates = rescheduleDates(plan, visit, await this.plans.listVisits(plan.planId), now);
    const placed = await this.placeOn(plan, visit, dates, now.toISOString());
    const { startTime, endTime } = visit.visitWindowSnapshot ?? plan.visitWindow;
    return placed
      .filter((candidate) => candidate.crewAssignment?.crewId)
      .map((candidate) => ({
        date: candidate.serviceDate!,
        ...(startTime ? { startTime } : {}),
        ...(endTime ? { endTime } : {}),
        timezone: planTimezone(plan),
      }));
  }

  /** The wash on each date, with the crew committed to it. No crew means no room that day. */
  private async placeOn(plan: CustomerPlanRecord, visit: PackageVisitRecord, dates: string[], now: string): Promise<PackageVisitRecord[]> {
    if (dates.length === 0) return [];
    const unassigned = withoutCrewAssignment({ ...visit, ...operationalSnapshot(plan) });
    try {
      return await this.defaultCrews().place({
        vendorId: plan.vendorId,
        offeringId: plan.offeringId || plan.packageId,
        visits: dates.map((date) => movedTo(unassigned, date)),
        now,
      });
    } catch (error) {
      this.logger.error({ event: 'package_visit_reschedule_lookup_failed', visitId: visit.visitId, error: error instanceof Error ? error.message : String(error) });
      throw new BookingError('DEPENDENCY_UNAVAILABLE', 'Open dates could not be checked; try again', 503, undefined, true);
    }
  }

  /** Reserved washes whose visit does not exist yet. They cannot be opened, moved or started. */
  private async projectedOccurrences(plan: CustomerPlanRecord): Promise<ProjectedOccurrence[]> {
    if (!isRolling(plan) || !plan.capacityReservationId || plan.cancellation) return [];
    const [allocations, visits] = await Promise.all([
      this.capacity().listAllocations(plan.capacityReservationId),
      this.plans.listVisits(plan.planId),
    ]);
    const stored = new Set(visits.map((visit) => visit.occurrenceId));
    const services = new Map(plan.includedServices.map((service) => [service.serviceKey ?? service.name, service]));
    const paid = plan.paidBillingCycles ?? [1];
    return occurrencesOf(plan.planId, allocations)
      .filter((item) => item.active && !stored.has(item.allocation.occurrenceId))
      .map(({ allocation }): ProjectedOccurrence => ({
        projected: true,
        occurrenceId: allocation.occurrenceId,
        serviceId: allocation.serviceId,
        serviceName: services.get(allocation.serviceId)?.name ?? allocation.serviceId,
        serviceDate: allocation.date,
        durationMinutes: services.get(allocation.serviceId)?.durationMinutes ?? allocation.crewMinutes,
        billingCycle: allocation.billingCycle,
        paymentEligibility: paid.includes(allocation.billingCycle) ? PAYMENT_ELIGIBILITY.COVERED : PAYMENT_ELIGIBILITY.PENDING_RENEWAL,
      }))
      .sort((left, right) => left.serviceDate.localeCompare(right.serviceDate));
  }

  private async customerVisitResponse(visit: PackageVisitRecord, actor: VisitActor): Promise<PackageVisitResponse | CustomerPackageVisitResponse> {
    if (actor.kind !== 'customer') return toVisitResponse(visit);
    const response = { ...toVisitResponse(visit) };
    delete response.missedNotes;
    delete response.missedEvidenceKeys;
    delete response.missedBy;
    delete response.pendingTransfer;
    if (!visit.crewAssignment?.crewId) return { ...response, assignedWasher: null };
    try {
      const crew = (await this.crews.listCrews(visit.vendorId)).find((item) => item.crewId === visit.crewAssignment!.crewId);
      // Whoever works on the visit comes first; a team queue visit has nobody until a member takes it.
      const workers = [
        ...effectiveClaims(visit, new Date()).map((claim) => claim.staffId),
        ...(visit.crewAssignment.assignedStaffIds ?? []),
      ];
      const member = workers.map((staffId) => crew?.staff.find((item) => item.staffId === staffId)).find(Boolean);
      if (!member?.name) return { ...response, assignedWasher: null };
      return { ...response, assignedWasher: { staffId: member.staffId, displayName: privacySafeName(member.name), verified: member.status === 'ACTIVE' } };
    } catch {
      // A read-side vendor dependency outage must not leak assignment data or fail a customer visit read.
      return { ...response, assignedWasher: null };
    }
  }

  /** Customer proof is visible only after operations approves the completed evidence. */
  async proof(request: LambdaRequest): Promise<{ visitId: string; validationStatus: string | null; photos: SignedEvidencePhoto[] }> {
    const actor = resolveVisitActor(request);
    const plan = await this.requirePlanAccess(pathParam(request, 'planId'), actor);
    const visit = await this.requireVisit(plan.planId, pathParam(request, 'visitId'));
    // Checked before the review state, so a wash finished without photos never reads as "waiting for review".
    if (!visit.completionEvidence || completionPhotos(visit.completionEvidence).length === 0) {
      throw new NotFoundError('Visit evidence not found');
    }
    return {
      visitId: visit.visitId,
      validationStatus: visit.validationStatus ?? null,
      photos: visit.validationStatus === VISIT_VALIDATION_STATUS.APPROVED
        ? await signEvidencePhotos(visit.completionEvidence, this.evidence)
        : [],
    };
  }

  /**
   * Vendor schedules a single visit: reserve Availability, then debit sold
   * capacity for that civil date, then persist SCHEDULED.
   */
  async schedule(request: LambdaRequest): Promise<PackageVisitResponse> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const visitId = pathParam(request, 'visitId');
    const idempotencyKey = requireIdempotency(request);
    const plan = await this.requirePlanAccess(planId, actor);
    this.assertPlanPaid(plan);

    const body = (request.body ?? {}) as Record<string, unknown>;
    const schedule = {
      date: String(body.date ?? ''),
      startTime: String(body.startTime ?? ''),
      timezone: String(body.timezone ?? ''),
      branchId: String(body.branchId ?? ''),
      durationMinutes: Number(body.durationMinutes ?? 0),
    };
    assertSchedulePayload(schedule);

    const visit = await this.requireVisit(planId, visitId);
    assertV2CommitmentUnchanged(visit, 'schedule');
    if (visit.status === PACKAGE_VISIT_STATUS.SCHEDULED && visit.schedule) {
      if (sameSchedule(visit.schedule, schedule)) return toVisitResponse(visit);
      throw new BookingError('VISIT_ALREADY_SCHEDULED', 'Visit is already scheduled; use reschedule', 409, 'visitId', false);
    }

    const durationMinutes = schedule.durationMinutes || visit.durationMinutes;
    const reserved = await this.availability.reserveBooking({
      bookingId: visit.visitId,
      customerId: plan.customerId,
      vendorId: plan.vendorId,
      branchId: schedule.branchId,
      offeringId: plan.offeringId || plan.packageId,
      vehicleType: plan.vehicleType,
      date: schedule.date,
      startTime: schedule.startTime,
      timezone: schedule.timezone,
      durationMinutes,
      packageVisitId: visit.visitId,
      planId: plan.planId,
      ...(plan.location.communityId ? { communityId: plan.location.communityId } : {}),
    });

    try {
      await this.reserveVisitSold(plan, visit.visitId, {
        date: reserved.date,
        startTime: reserved.startTime,
        endTime: reserved.endTime,
        durationMinutes: reserved.durationMinutes ?? durationMinutes,
      });
    } catch (error) {
      await this.releaseQuietly(visit.visitId);
      throw error;
    }

    const now = new Date().toISOString();
    const nextSchedule: PackageVisitSchedule = {
      date: reserved.date,
      startTime: reserved.startTime,
      endTime: reserved.endTime,
      timezone: reserved.timezone,
      branchId: schedule.branchId,
      slotId: reserved.slotId,
      allocationId: visit.visitId,
      durationMinutes: reserved.durationMinutes ?? durationMinutes,
    };
    const scheduled: PackageVisitRecord = {
      ...visit,
      ...operationalSnapshot(plan),
      status: PACKAGE_VISIT_STATUS.SCHEDULED,
      schedule: nextSchedule,
      scheduleHistory: appendScheduleHistory(visit, {
        at: now,
        action: 'scheduled',
        by: actor.kind === 'vendor' ? actor.staffId : actor.customerId,
        to: nextSchedule,
        reason: `idempotency:${idempotencyKey}`,
      }),
      durationMinutes: nextSchedule.durationMinutes,
      updatedAt: now,
      version: visit.version + 1,
    };

    const next = await this.withDefaultCrew(plan, scheduled, now);
    try {
      await this.saveScheduled(visit, next, now);
    } catch (error) {
      await this.releaseQuietly(visit.visitId);
      await this.releaseVisitSoldQuietly(visit.visitId);
      if (error instanceof ConditionalWriteConflictError) {
        throw new ConflictError('Visit was updated concurrently; retry with the same idempotency key');
      }
      throw error;
    }

    await this.refreshPlanProgress(plan.planId);
    this.logger.info({
      event: 'package_visit_scheduled',
      planId: plan.planId,
      visitId: visit.visitId,
      date: nextSchedule.date,
      idempotencyKey,
    });
    return toVisitResponse(next);
  }

  /**
   * Reschedule: reserve replacement slot first; only release the old reservation
   * after the new one succeeds. On reserve failure the original visit stays intact.
   */
  async reschedule(request: LambdaRequest): Promise<PackageVisitResponse> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const visitId = pathParam(request, 'visitId');
    const idempotencyKey = requireIdempotency(request);
    const plan = await this.requirePlanAccess(planId, actor);
    if (actor.kind === 'customer' && actor.customerId !== plan.customerId) {
      throw new ForbiddenError('Not authorized to reschedule this visit');
    }
    if (actor.kind === 'vendor') assertVendorStaffForPlan(actor, plan);
    this.assertPlanPaid(plan);

    const body = (request.body ?? {}) as Record<string, unknown>;
    const visit = await this.requireVisit(plan.planId, visitId);
    assertV2CommitmentUnchanged(visit, 'reschedule');
    if (isWindowVisit(visit)) return this.rescheduleWindowVisit({ plan, visit, body, actor, idempotencyKey });

    const schedule = {
      date: String(body.date ?? ''),
      startTime: String(body.startTime ?? ''),
      timezone: String(body.timezone ?? ''),
      branchId: String(body.branchId ?? ''),
      durationMinutes: Number(body.durationMinutes ?? 0),
    };
    assertSchedulePayload(schedule);

    if (visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED || !visit.schedule) {
      throw new BookingError('VISIT_NOT_SCHEDULED', 'Only scheduled visits can be rescheduled', 409, 'visitId', false);
    }
    if (sameSchedule(visit.schedule, schedule)) return toVisitResponse(visit);

    const newAllocationId = `${visit.visitId}-rs-${idempotencyKey.slice(0, 8)}`;
    const durationMinutes = schedule.durationMinutes || visit.durationMinutes;
    let reserved;
    try {
      reserved = await this.availability.reserveBooking({
        bookingId: newAllocationId,
        customerId: plan.customerId,
        vendorId: plan.vendorId,
        branchId: schedule.branchId,
        offeringId: plan.offeringId || plan.packageId,
        vehicleType: plan.vehicleType,
        date: schedule.date,
        startTime: schedule.startTime,
        timezone: schedule.timezone,
        durationMinutes,
        packageVisitId: visit.visitId,
        planId: plan.planId,
        ...(plan.location.communityId ? { communityId: plan.location.communityId } : {}),
      });
    } catch (error) {
      this.logger.warn({
        event: 'package_visit_reschedule_reserve_failed',
        planId: plan.planId,
        visitId: visit.visitId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    // Move sold capacity: release the old day debit first so the same visitId can
    // re-reserve on the new date (visit reservation is keyed by visitId).
    await this.releaseVisitSoldQuietly(visit.visitId);
    try {
      await this.reserveVisitSold(plan, visit.visitId, {
        date: reserved.date,
        startTime: reserved.startTime,
        endTime: reserved.endTime,
        durationMinutes: reserved.durationMinutes ?? durationMinutes,
      });
    } catch (error) {
      await this.releaseQuietly(newAllocationId);
      // Best-effort restore of the previous day debit when the new date is unavailable.
      if (previousScheduleRestorable(visit.schedule)) {
        await this.reserveVisitSoldQuietly(plan, visit.visitId, visit.schedule!);
      }
      throw error;
    }

    const now = new Date().toISOString();
    const previous = visit.schedule;
    const nextSchedule: PackageVisitSchedule = {
      date: reserved.date,
      startTime: reserved.startTime,
      endTime: reserved.endTime,
      timezone: reserved.timezone,
      branchId: schedule.branchId,
      slotId: reserved.slotId,
      allocationId: newAllocationId,
      durationMinutes: reserved.durationMinutes ?? durationMinutes,
    };
    const rescheduled: PackageVisitRecord = withoutCrewAssignment({
      ...visit,
      ...operationalSnapshot(plan),
      status: PACKAGE_VISIT_STATUS.SCHEDULED,
      schedule: nextSchedule,
      scheduleHistory: appendScheduleHistory(visit, {
        at: now,
        action: 'rescheduled',
        by: actor.kind === 'vendor' ? actor.staffId : actor.customerId,
        from: previous,
        to: nextSchedule,
        reason: `idempotency:${idempotencyKey}`,
      }),
      durationMinutes: nextSchedule.durationMinutes,
      updatedAt: now,
      version: visit.version + 1,
    });

    // The old crew was planned for the old date; the crew committed to the new one takes over.
    const next = await this.withDefaultCrew(plan, rescheduled, now);
    try {
      await this.saveScheduled(visit, next, now);
    } catch (error) {
      await this.releaseQuietly(newAllocationId);
      await this.releaseVisitSoldQuietly(visit.visitId);
      if (previousScheduleRestorable(previous)) {
        await this.reserveVisitSoldQuietly(plan, visit.visitId, previous);
      }
      if (error instanceof ConditionalWriteConflictError) {
        throw new ConflictError('Visit was updated concurrently; retry with the same idempotency key');
      }
      throw error;
    }

    await this.releaseQuietly(previous.allocationId ?? visit.visitId);
    await this.refreshPlanProgress(plan.planId);
    return toVisitResponse(next);
  }

  /** Moves a package wash to another day in the same arrival window. Nothing is reserved elsewhere: the crew's day is the limit. */
  private async rescheduleWindowVisit(input: {
    plan: CustomerPlanRecord;
    visit: PackageVisitRecord;
    body: Record<string, unknown>;
    actor: VisitActor;
    idempotencyKey: string;
  }): Promise<PackageVisitResponse> {
    const { plan, visit, body, actor, idempotencyKey } = input;
    const clock = new Date();
    const now = clock.toISOString();
    const date = String(body.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new BookingError('INVALID_SCHEDULE', 'date must be YYYY-MM-DD', 400, 'date', false);
    }
    const startTime = visit.visitWindowSnapshot?.startTime;
    if (body.startTime !== undefined && startTime && body.startTime !== startTime) {
      throw new BookingError('INVALID_SCHEDULE', 'This wash can move to another day, not to another arrival window', 400, 'startTime', false);
    }
    assertWindowVisitMovable(visit, clock);
    // Also answers a retry of a move that was already saved.
    if (visit.serviceDate === date) return toVisitResponse(visit);

    const offered = rescheduleDates(plan, visit, await this.plans.listVisits(plan.planId, { consistent: true }), clock);
    const [placed] = offered.includes(date) ? await this.placeOn(plan, visit, [date], now) : [];
    if (!placed?.crewAssignment?.crewId) {
      throw new BookingError('RESCHEDULE_DATE_UNAVAILABLE', 'This day is no longer open; choose another one', 409, 'date', false);
    }
    const next: PackageVisitRecord = {
      ...placed,
      scheduleHistory: appendScheduleHistory(visit, {
        at: now,
        action: 'rescheduled',
        by: actor.kind === 'vendor' ? actor.staffId : actor.customerId,
        from: windowSnapshot(visit),
        to: windowSnapshot(placed),
        reason: `idempotency:${idempotencyKey}`,
      }),
      updatedAt: now,
      version: visit.version + 1,
    };
    try {
      await this.saveScheduled(visit, next, now);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        throw new ConflictError('Visit was updated concurrently; retry with the same idempotency key');
      }
      throw error;
    }
    this.logger.info({ event: 'package_visit_moved', planId: plan.planId, visitId: visit.visitId, from: visit.serviceDate, to: date });
    await this.refreshPlanProgress(plan.planId);
    return toVisitResponse(next);
  }

  async cancel(request: LambdaRequest): Promise<PackageVisitResponse> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const visitId = pathParam(request, 'visitId');
    const plan = await this.requirePlanAccess(planId, actor);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : undefined;

    const visit = await this.requireVisit(plan.planId, visitId);
    if (visit.status !== PACKAGE_VISIT_STATUS.CANCELLED) assertV2CommitmentUnchanged(visit, 'cancel');
    if (visit.status === PACKAGE_VISIT_STATUS.CANCELLED) return toVisitResponse(visit);
    assertVisitTransition(visit.status, PACKAGE_VISIT_STATUS.CANCELLED);

    const allocationId = visit.schedule?.allocationId ?? (visit.schedule ? visit.visitId : undefined);
    if (allocationId) await this.releaseQuietly(allocationId);
    if (visit.schedule) await this.releaseVisitSoldQuietly(visit.visitId);

    const now = new Date().toISOString();
    const actorId = actor.kind === 'vendor' ? actor.staffId : actor.customerId;
    const next: PackageVisitRecord = withoutCrewAssignment({
      ...visit,
      status: PACKAGE_VISIT_STATUS.CANCELLED,
      schedule: undefined,
      scheduleId: undefined,
      scheduleStartDate: undefined,
      scheduleEndDate: undefined,
      scheduleHistory: appendScheduleHistory(visit, {
        at: now,
        action: 'cancelled',
        by: actorId,
        from: {
          ...(visit.schedule ?? {}),
          ...(visit.scheduleStartDate ? { scheduleStartDate: visit.scheduleStartDate } : {}),
          ...(visit.scheduleEndDate ? { scheduleEndDate: visit.scheduleEndDate } : {}),
        },
        reason,
      }),
      cancelledAt: now,
      cancelledBy: actorId,
      ...(reason ? { cancelReason: reason } : {}),
      updatedAt: now,
      version: visit.version + 1,
    });
    await this.plans.saveVisit(
      next,
      visit.version,
      ...visitLifecycleOutbox(visit, next, { cancelledBy: actor.kind === 'vendor' ? 'vendor' : 'customer' }),
    );
    await this.refreshPlanProgress(plan.planId);
    return toVisitResponse(next);
  }

  /**
   * Manager-only SCHEDULED → BLOCKED. Persists blockReason and audit history.
   * Does not release Availability capacity or clear crew assignment.
   */
  async block(request: LambdaRequest): Promise<PackageVisitResponse> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const visitId = pathParam(request, 'visitId');
    const plan = await this.requirePlanAccess(planId, actor);
    assertVendorStaffForPlan(actor, plan);
    assertVendorManager(actor);

    const body = (request.body ?? {}) as Record<string, unknown>;
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason) throw new ValidationError('reason is required to block a visit');
    if (reason.length > 500) throw new ValidationError('reason must be at most 500 characters');

    const visit = await this.requireVisit(plan.planId, visitId);
    if (visit.status === PACKAGE_VISIT_STATUS.BLOCKED) {
      if (visit.blockReason === reason) return toVisitResponse(visit);
      throw new BookingError(
        'VISIT_ALREADY_BLOCKED',
        'Visit is already blocked; unblock before changing the reason',
        409,
        'status',
        false,
      );
    }
    assertNoPendingTransfer(visit);
    assertVisitTransition(visit.status, PACKAGE_VISIT_STATUS.BLOCKED);

    const now = new Date().toISOString();
    const next: PackageVisitRecord = {
      ...visit,
      status: PACKAGE_VISIT_STATUS.BLOCKED,
      blockedAt: now,
      blockedBy: actor.staffId,
      blockReason: reason,
      scheduleHistory: appendScheduleHistory(visit, {
        at: now,
        action: 'blocked',
        by: actor.staffId,
        from: visit.schedule,
        to: visit.schedule,
        reason,
      }),
      updatedAt: now,
      version: visit.version + 1,
    };
    await this.plans.saveVisit(next, visit.version);
    await this.refreshPlanProgress(plan.planId);
    this.logger.info({
      event: 'package_visit_blocked',
      planId: plan.planId,
      visitId: visit.visitId,
      blockedBy: actor.staffId,
    });
    return toVisitResponse(next);
  }

  /**
   * Manager-only BLOCKED → SCHEDULED. Clears block fields and appends audit history.
   * Keeps the schedule reservation and any crew assignment.
   */
  async unblock(request: LambdaRequest): Promise<PackageVisitResponse> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const visitId = pathParam(request, 'visitId');
    const plan = await this.requirePlanAccess(planId, actor);
    assertVendorStaffForPlan(actor, plan);
    assertVendorManager(actor);

    const visit = await this.requireVisit(plan.planId, visitId);
    if (visit.status === PACKAGE_VISIT_STATUS.SCHEDULED) return toVisitResponse(visit);
    // Unblock is BLOCKED → SCHEDULED only (UNSCHEDULED → SCHEDULED is schedule/crew).
    if (visit.status !== PACKAGE_VISIT_STATUS.BLOCKED) {
      throw new BookingError(
        'INVALID_VISIT_TRANSITION',
        `Cannot transition visit from ${visit.status} to ${PACKAGE_VISIT_STATUS.SCHEDULED}`,
        409,
        'status',
        false,
      );
    }
    assertVisitTransition(visit.status, PACKAGE_VISIT_STATUS.SCHEDULED);

    const now = new Date().toISOString();
    const next: PackageVisitRecord = {
      ...visit,
      status: PACKAGE_VISIT_STATUS.SCHEDULED,
      updatedAt: now,
      version: visit.version + 1,
      scheduleHistory: appendScheduleHistory(visit, {
        at: now,
        action: 'unblocked',
        by: actor.staffId,
        from: visit.schedule,
        to: visit.schedule,
        ...(visit.blockReason ? { reason: visit.blockReason } : {}),
      }),
    };
    delete next.blockedAt;
    delete next.blockedBy;
    delete next.blockReason;
    await this.plans.saveVisit(next, visit.version);
    await this.refreshPlanProgress(plan.planId);
    this.logger.info({
      event: 'package_visit_unblocked',
      planId: plan.planId,
      visitId: visit.visitId,
      unblockedBy: actor.staffId,
    });
    return toVisitResponse(next);
  }

  async start(request: LambdaRequest): Promise<PackageVisitResponse> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const visitId = pathParam(request, 'visitId');
    const plan = await this.requirePlanAccess(planId, actor);
    assertVendorStaffForPlan(actor, plan);

    const target = await this.executionTarget(request, actor, plan, visitId, STAFF_VISIT_ACTION.START);
    return (await this.applyStart(target.plan, target.visit, target.staffId, new Date().toISOString(), target.team)).response;
  }

  /**
   * Plan-scoped start/complete. Managers keep their existing access to every visit
   * of their vendor. Any other vendor caller goes through the same crew-membership
   * authorization as the staff routes, resolved from Vendor Service, not JWT claims.
   */
  private async executionTarget(
    request: LambdaRequest,
    actor: Extract<VisitActor, { kind: 'vendor' }>,
    plan: CustomerPlanRecord,
    visitId: string,
    action: StaffVisitAction,
  ): Promise<{ plan: CustomerPlanRecord; visit: PackageVisitRecord; staffId: string; team?: { activeStaffIds: ReadonlySet<string> } }> {
    if (actor.isManager) {
      return { plan, visit: await this.requireVisit(plan.planId, visitId), staffId: actor.staffId };
    }
    const authorized = await authorizeStaffVisitAction(
      { vendors: this.access(), crews: this.crews, plans: this.plans },
      { ...request, pathParameters: { ...(request.pathParameters ?? {}), visitId } },
      action,
    );
    if (authorized.plan.planId !== plan.planId) throw new NotFoundError('Visit not found');
    return {
      plan: authorized.plan,
      visit: authorized.visit,
      staffId: authorized.staffId,
      team: { activeStaffIds: new Set(activeStaff(authorized.crew).map((member) => member.staffId)) },
    };
  }

  /**
   * SCHEDULED → IN_PROGRESS. Already in progress returns the stored visit.
   * `nowIso` is the server clock. A client timestamp is never accepted here.
   *
   * With `team`, the caller is a crew member working from the shared queue: the start needs a
   * free place, so a second member gets VISIT_ALREADY_CLAIMED or VISIT_ALREADY_STARTED. When the
   * visit needs several workers, later members join it. A manager start carries no `team`.
   */
  async applyStart(
    plan: CustomerPlanRecord,
    visit: PackageVisitRecord,
    staffId: string,
    nowIso: string,
    team?: { activeStaffIds: ReadonlySet<string> },
  ): Promise<{ response: PackageVisitResponse; idempotent: boolean }> {
    this.assertSamePlan(plan, visit);
    if (visit.status === PACKAGE_VISIT_STATUS.IN_PROGRESS) {
      if (!team || queueState(visit, staffId, new Date(nowIso)) === VISIT_QUEUE_STATE.MINE) {
        return { response: toVisitResponse(visit), idempotent: true };
      }
      assertVisitDeliverable(visit);
      assertNoPendingTransfer(visit);
      return { response: toVisitResponse(await this.applyClaim(visit, staffId, new Date(nowIso))), idempotent: false };
    }
    assertVisitDeliverable(visit);
    assertNoPendingTransfer(visit);
    assertVisitTransition(visit.status, PACKAGE_VISIT_STATUS.IN_PROGRESS);

    const next: PackageVisitRecord = {
      ...visit,
      status: PACKAGE_VISIT_STATUS.IN_PROGRESS,
      startedAt: nowIso,
      startedBy: staffId,
      ...(team ? { claims: withClaim(visit, staffId, new Date(nowIso), { started: true, activeStaffIds: team.activeStaffIds }) } : {}),
      updatedAt: nowIso,
      version: visit.version + 1,
    };
    await this.plans.saveVisit(next, visit.version, ...visitLifecycleOutbox(visit, next));

    if (plan.status !== 'ACTIVE') {
      await this.plans.savePlan(
        {
          ...plan,
          status: 'ACTIVE',
          firstJobId: plan.firstJobId ?? visit.visitId,
          billingPeriodStart: plan.billingPeriodStart ?? nowIso,
          updatedAt: nowIso,
          version: plan.version + 1,
        },
        plan.version,
      ).catch(() => undefined);
    }
    await this.refreshPlanProgress(plan.planId);
    return { response: toVisitResponse(next), idempotent: false };
  }

  /**
   * Takes a place on a visit for one crew member. The write is conditioned on the version the
   * caller was authorized against, so of two members taking the last place exactly one succeeds.
   */
  async applyClaim(
    visit: PackageVisitRecord,
    staffId: string,
    now: Date,
    activeStaffIds?: ReadonlySet<string>,
  ): Promise<PackageVisitRecord> {
    const started = visit.status === PACKAGE_VISIT_STATUS.IN_PROGRESS;
    if (!started && visit.status !== PACKAGE_VISIT_STATUS.SCHEDULED) {
      throw new BookingError('VISIT_NOT_CLAIMABLE', `A ${visit.status} visit cannot be taken`, 409, 'visitId', false);
    }
    assertVisitDeliverable(visit);
    assertNoPendingTransfer(visit);
    if (queueState(visit, staffId, now, activeStaffIds) === VISIT_QUEUE_STATE.MINE) return visit;
    assertClaimDue(visit, now);
    const next: PackageVisitRecord = {
      ...visit,
      claims: withClaim(visit, staffId, now, { started, activeStaffIds }),
      updatedAt: now.toISOString(),
      version: visit.version + 1,
    };
    const event = started ? VISIT_ASSIGNMENT_EVENT.JOINED : VISIT_ASSIGNMENT_EVENT.CLAIMED;
    await this.saveClaimChange(visit, next, event, staffId, now);
    return next;
  }

  private async saveClaimChange(
    visit: PackageVisitRecord,
    next: PackageVisitRecord,
    event: VisitAssignmentEvent,
    staffId: string,
    now: Date,
  ): Promise<void> {
    await this.plans.saveVisitAssignmentWithHistory({
      next,
      expectedVersion: visit.version,
      history: buildAssignmentHistoryEntry({
        visit,
        next,
        eventId: `${event}#${staffId}#${visit.version}`,
        event,
        actorId: staffId,
        now: now.toISOString(),
      }),
    });
  }

  /**
   * Completes a visit and consumes one entitlement unit idempotently.
   * The body must carry a fully-done checklist and may carry evidence object keys.
   * Retry-safe: if already COMPLETED with entitlementConsumed and the same evidence,
   * returns the visit.
   */
  async complete(request: LambdaRequest): Promise<PackageVisitResponse> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    const visitId = pathParam(request, 'visitId');
    requireIdempotency(request);
    const plan = await this.requirePlanAccess(planId, actor);
    assertVendorStaffForPlan(actor, plan);
    const input = parseCompleteVisitBody(request.body);

    const target = await this.executionTarget(request, actor, plan, visitId, STAFF_VISIT_ACTION.COMPLETE);
    return (await this.applyComplete(
      target.plan,
      target.visit,
      target.staffId,
      new Date().toISOString(),
      input,
      request.context.authContext?.userId?.trim() || undefined,
    )).response;
  }

  /**
   * IN_PROGRESS → COMPLETED. Consumes one entitlement only when the visit is not
   * already completed with entitlementConsumed. A repeated call with the same
   * evidence returns that visit; different evidence is refused (409), and is
   * reported as EVIDENCE_LOCKED once the visit has been APPROVED.
   *
   * Explicit, unresolved blocking issues linked to the visit refuse completion
   * with 409 BLOCKING_ISSUE_OPEN. The read is strongly consistent, but an
   * issue filed between that read and the write below can still slip through; ops
   * review (which re-checks) is the backstop before payout.
   *
   * Evidence storage gap: when EVIDENCE_BUCKET is unset, only checklist-only
   * completion is possible and evidence keys are refused with 501. The visit
   * still lands in PENDING_REVIEW with payoutEligible false.
   */
  async applyComplete(
    plan: CustomerPlanRecord,
    visit: PackageVisitRecord,
    staffId: string,
    nowIso: string,
    input: CompletionSubmission,
    actorUserId?: string,
  ): Promise<{ response: PackageVisitResponse; idempotent: boolean }> {
    this.assertSamePlan(plan, visit);
    if (visit.status === PACKAGE_VISIT_STATUS.COMPLETED && visit.entitlementConsumed) {
      assertReplayMatches(visit, input);
      return { response: toVisitResponse(visit), idempotent: true };
    }
    assertVisitTransition(visit.status, PACKAGE_VISIT_STATUS.COMPLETED);
    assertVisitDeliverable(visit);
    assertNoPendingTransfer(visit);
    await this.assertNoBlockingIssues(visit.visitId);
    const evidenceKeys = input.evidenceObjectKeys ?? input.photos?.map((photo) => photo.objectKey) ?? [];
    await this.assertEvidenceUploaded(visit, evidenceKeys);

    const completed: PackageVisitRecord = {
      ...visit,
      status: PACKAGE_VISIT_STATUS.COMPLETED,
      entitlementConsumed: true,
      completedAt: nowIso,
      completedBy: staffId,
      completionEvidence: buildCompletionEvidence(input, { staffId, userId: actorUserId }, nowIso),
      validationStatus: VISIT_VALIDATION_STATUS.PENDING_REVIEW,
      payoutEligible: false,
      updatedAt: nowIso,
      version: visit.version + 1,
    };

    const allVisits = await this.plans.listVisits(plan.planId);
    const merged = allVisits.map((row) => (row.visitId === visit.visitId ? completed : row));
    const progress = planProgress(plan, merged);
    const nextPlan: CustomerPlanRecord = {
      ...plan,
      remainingVisits: progress.remainingVisits,
      scheduleState: progress.scheduleState,
      visitProgress: {
        totalVisits: progress.totalVisits,
        remainingVisits: progress.remainingVisits,
        completedVisits: progress.completedVisits,
        cancelledVisits: progress.cancelledVisits,
        missedVisits: progress.missedVisits,
        scheduledVisits: progress.scheduledVisits,
        unscheduledVisits: progress.unscheduledVisits,
        inProgressVisits: progress.inProgressVisits,
      },
      updatedAt: nowIso,
      version: plan.version + 1,
    };

    try {
      await this.plans.completeVisitAndUpdatePlan({
        visit: completed,
        expectedVisitVersion: visit.version,
        plan: nextPlan,
        expectedPlanVersion: plan.version,
        ...(packageVisitEventsEnabled() ? { outbox: visitCompletedOutbox({ ...completed, completedAt: nowIso }) } : {}),
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const latest = await this.requireVisit(plan.planId, visit.visitId);
        if (latest.status === PACKAGE_VISIT_STATUS.COMPLETED && latest.entitlementConsumed) {
          assertReplayMatches(latest, input);
          return { response: toVisitResponse(latest), idempotent: true };
        }
        throw new ConflictError('Visit completion conflict; retry with the same idempotency key');
      }
      throw error;
    }

    this.logger.info({
      event: 'package_visit_completed',
      planId: plan.planId,
      visitId: visit.visitId,
      remainingVisits: progress.remainingVisits,
      completedBy: staffId,
    });
    return { response: toVisitResponse(completed), idempotent: false };
  }

  /**
   * SCHEDULED → MISSED, only once the stored window has ended on the server clock.
   * Does not consume an entitlement. Already missed returns the stored visit.
   */
  async applyMiss(
    plan: CustomerPlanRecord,
    visit: PackageVisitRecord,
    staffId: string,
    now: Date,
  ): Promise<{ response: PackageVisitResponse; idempotent: boolean }> {
    this.assertSamePlan(plan, visit);
    if (visit.status === PACKAGE_VISIT_STATUS.MISSED) {
      return { response: toVisitResponse(visit), idempotent: true };
    }
    assertNoPendingTransfer(visit);
    assertVisitTransition(visit.status, PACKAGE_VISIT_STATUS.MISSED);
    const elapsed = windowElapsed({
      now,
      // Exact slot date, or the last day of a range commitment.
      scheduledDate: visit.schedule?.date ?? visit.scheduleEndDate,
      snapshot: visit.visitWindowSnapshot,
    });
    if (elapsed === 'unknown') {
      throw new BookingError('WINDOW_CLOCK_UNKNOWN', 'The visit window has no stored end time, so it cannot be marked missed.', 409, 'visitWindow', false);
    }
    if (elapsed === 'open') {
      throw new BookingError('WINDOW_NOT_ELAPSED', 'The visit window has not ended.', 409, 'visitWindow', false);
    }

    const nowIso = now.toISOString();
    const next: PackageVisitRecord = {
      ...visit,
      status: PACKAGE_VISIT_STATUS.MISSED,
      missedAt: nowIso,
      missedBy: staffId,
      updatedAt: nowIso,
      version: visit.version + 1,
    };
    try {
      await this.plans.saveVisit(next, visit.version);
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      const latest = await this.requireVisit(plan.planId, visit.visitId);
      if (latest.status === PACKAGE_VISIT_STATUS.MISSED) return { response: toVisitResponse(latest), idempotent: true };
      throw new ConflictError('Visit was updated concurrently');
    }
    await this.refreshPlanProgress(plan.planId);
    return { response: toVisitResponse(next), idempotent: false };
  }

  /**
   * Vendor confirms schedules for multiple unscheduled visits.
   * Not globally atomic across Availability: processes sequentially, records PARTIAL
   * when some reservations fail, and never marks COMPLETE if any remain UNSCHEDULED.
   */
  async confirmSchedules(request: LambdaRequest): Promise<{
    planId: string;
    scheduleState: string;
    scheduled: PackageVisitResponse[];
    failed: Array<{ visitId: string; code: string; message: string }>;
  }> {
    const actor = resolveVisitActor(request);
    const planId = pathParam(request, 'planId');
    requireIdempotency(request);
    const plan = await this.requirePlanAccess(planId, actor);
    assertVendorStaffForPlan(actor, plan);
    this.assertPlanPaid(plan);

    const body = (request.body ?? {}) as { visits?: unknown };
    if (!Array.isArray(body?.visits) || body?.visits?.length === 0) {
      throw new ValidationError('visits array is required');
    }

    await this.plans.savePlan(
      {
        ...plan,
        scheduleState: PACKAGE_SCHEDULE_STATE.IN_PROGRESS,
        updatedAt: new Date().toISOString(),
        version: plan.version + 1,
      },
      plan.version,
    ).catch(() => undefined);

    const scheduled: PackageVisitResponse[] = [];
    const failed: Array<{ visitId: string; code: string; message: string }> = [];

    for (const entry of body?.visits) {
      const item = (entry ?? {}) as Record<string, unknown>;
      const visitId = typeof item.visitId === 'string' ? item.visitId.trim() : '';
      if (!visitId) {
        failed.push({ visitId: '', code: 'VALIDATION_ERROR', message: 'visitId is required' });
        continue;
      }
      try {
        const synthetic: LambdaRequest = {
          ...request,
          pathParameters: { ...(request.pathParameters ?? {}), planId, visitId },
          body: {
            date: item.date,
            startTime: item.startTime,
            timezone: item.timezone,
            branchId: item.branchId,
            durationMinutes: item.durationMinutes,
          },
        };
        scheduled.push(await this.schedule(synthetic));
      } catch (error) {
        failed.push({
          visitId,
          code: error instanceof BookingError ? error.code : 'SCHEDULE_FAILED',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const progress = await this.refreshPlanProgress(planId);
    const scheduleState = failed.length > 0
      ? PACKAGE_SCHEDULE_STATE.PARTIAL
      : progress.scheduleState;

    if (scheduleState !== progress.scheduleState) {
      const latest = await this.plans.getPlan(planId);
      if (latest) {
        await this.plans.savePlan(
          { ...latest, scheduleState, updatedAt: new Date().toISOString(), version: latest.version + 1 },
          latest.version,
        ).catch(() => undefined);
      }
    }

    return { planId, scheduleState, scheduled, failed };
  }

  private async assertNoBlockingIssues(visitId: string): Promise<void> {
    const blocking = await this.issues.listBlockingVisitIssues(visitId);
    if (blocking.length > 0) {
      throw new BookingError(
        'BLOCKING_ISSUE_OPEN',
        'Resolve the blocking issue linked to this visit before completing it',
        409,
        'visitId',
        false,
      );
    }
  }

  private async assertEvidenceUploaded(visit: PackageVisitRecord, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    assertEvidenceKeysBelongToVisit(keys, visit.vendorId, visit.visitId);
    const storage = this.evidence();
    if (!storage.isConfigured()) throw storageNotConfigured();
    for (const key of keys) {
      if (!(await storage.headObject(key))) {
        throw new BookingError(
          'EVIDENCE_NOT_UPLOADED',
          'An evidence object has not been uploaded yet',
          409,
          'evidenceObjectKeys',
          false,
        );
      }
    }
  }

  private assertSamePlan(plan: CustomerPlanRecord, visit: PackageVisitRecord): void {
    if (visit.planId !== plan.planId || visit.vendorId !== plan.vendorId) {
      throw new ForbiddenError('Not authorized to update this visit');
    }
  }

  async refreshPlanProgress(planId: string) {
    const plan = await this.plans.getPlan(planId);
    if (!plan) return computeVisitProgress([]);
    const visits = await this.plans.listVisits(planId);
    const progress = planProgress(plan, visits);
    const now = new Date().toISOString();
    try {
      await this.plans.savePlan(
        {
          ...plan,
          remainingVisits: progress.remainingVisits,
          scheduleState: progress.scheduleState,
          visitProgress: {
            totalVisits: progress.totalVisits,
            remainingVisits: progress.remainingVisits,
            completedVisits: progress.completedVisits,
            cancelledVisits: progress.cancelledVisits,
            missedVisits: progress.missedVisits,
            scheduledVisits: progress.scheduledVisits,
            unscheduledVisits: progress.unscheduledVisits,
            inProgressVisits: progress.inProgressVisits,
          },
          ...(plan.activatedAt && plan.validityDays && !plan.validUntil
            ? { validUntil: validityEndsAt(plan.activatedAt, plan.validityDays) }
            : {}),
          updatedAt: now,
          version: plan.version + 1,
        },
        plan.version,
      );
    } catch {
      // Progress is denormalized; visit rows remain authoritative.
    }
    await this.syncLinkedBookingServiceStartDate(plan, visits);
    return progress;
  }

  /**
   * Keep the linked first-job Booking.bookingDate aligned with the earliest
   * confirmed PackageVisit civil date. Does not invent a date when no slot exists,
   * and does not write schedule onto the package booking (GSI1 stays UNSCHEDULED).
   */
  private async syncLinkedBookingServiceStartDate(
    plan: CustomerPlanRecord,
    visits: readonly PackageVisitRecord[],
  ): Promise<void> {
    const bookingId = plan.firstJobId?.trim();
    if (!bookingId) return;
    const serviceStartDate = earliestConfirmedServiceDate(visits);
    try {
      const original = await this.bookings.getBookingDetailsItem(bookingId);
      if (!original) return;
      const current = (original.bookingDate ?? '').trim();
      const next = serviceStartDate ?? '';
      if (current === next) return;
      const booking = BookingsMapper.toDomain(original);
      await this.bookings.updateBooking(
        {
          ...booking,
          ...(next ? { bookingDate: next } : { bookingDate: '' }),
        },
        original,
      );
      this.logger.info({
        event: 'package_booking_service_start_synced',
        planId: plan.planId,
        bookingId,
        bookingDate: next || null,
      });
    } catch (error) {
      this.logger.error({
        event: 'package_booking_service_start_sync_failed',
        planId: plan.planId,
        bookingId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async requirePlanAccess(planId: string, actor: VisitActor): Promise<CustomerPlanRecord> {
    const plan = await this.plans.getPlan(planId);
    if (!plan) throw new NotFoundError(`Plan with ID ${planId} not found`);
    assertCustomerOrVendorForPlan(actor, plan);
    return plan;
  }

  private async requireVisit(planId: string, visitId: string): Promise<PackageVisitRecord> {
    const visit = await this.plans.getVisit(planId, visitId);
    if (!visit) throw new NotFoundError(`Visit ${visitId} not found`);
    return visit;
  }

  private assertPlanPaid(plan: CustomerPlanRecord): void {
    if (plan.paymentStatus !== 'PAID') {
      throw new BusinessRuleError('Package plan must be paid before scheduling visits');
    }
  }

  private async releaseQuietly(allocationId: string): Promise<void> {
    try {
      await this.availability.releaseAllocation(allocationId);
    } catch (error) {
      this.logger.error({
        event: 'package_visit_release_failed',
        allocationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async reserveVisitSold(
    plan: CustomerPlanRecord,
    visitId: string,
    schedule: Pick<PackageVisitSchedule, 'date' | 'startTime' | 'endTime' | 'durationMinutes'>,
  ): Promise<void> {
    const communityId = plan.location.communityId;
    if (!communityId) {
      throw new BookingError(
        'CAPACITY_UNAVAILABLE',
        'Plan community is required to reserve visit capacity',
        409,
        'location.communityId',
        false,
      );
    }
    const endTime = schedule.endTime
      || endTimeFromStart(schedule.startTime, schedule.durationMinutes ?? 30);
    await this.vendors.reserveVisitCapacity({
      vendorId: plan.vendorId,
      communityId,
      offeringId: plan.offeringId || plan.packageId,
      planId: plan.planId,
      visitId,
      date: schedule.date,
      startTime: schedule.startTime,
      endTime,
      demandQuantity: visitSlotUnits(schedule.durationMinutes),
    });
  }

  private async withDefaultCrew(plan: CustomerPlanRecord, visit: PackageVisitRecord, now: string): Promise<PackageVisitRecord> {
    if (visit.crewAssignment?.crewId) return visit;
    const [assigned] = await this.defaultCrews().assign({
      vendorId: plan.vendorId,
      offeringId: plan.offeringId || plan.packageId,
      visits: [visit],
      now,
    });
    return assigned ?? visit;
  }

  /** A crew that changed with the schedule gets its assignment-history row in the same write. */
  private async saveScheduled(visit: PackageVisitRecord, next: PackageVisitRecord, now: string): Promise<void> {
    const crewId = next.crewAssignment?.crewId;
    const outbox = visitLifecycleOutbox(visit, next, { crewCause: 'automatic' });
    if (next.crewAssignment?.assignedBy !== DEFAULT_CREW_ACTOR || crewId === visit.crewAssignment?.crewId) {
      await this.plans.saveVisit(next, visit.version, ...outbox);
      return;
    }
    await this.plans.saveVisitAssignmentWithHistory({
      next,
      expectedVersion: visit.version,
      ...(outbox.length > 0 ? { outbox } : {}),
      history: buildAssignmentHistoryEntry({
        visit,
        next,
        eventId: `DEFAULT_CREW#${next.version}`,
        event: visit.crewAssignment?.crewId ? VISIT_ASSIGNMENT_EVENT.REASSIGNED : VISIT_ASSIGNMENT_EVENT.ASSIGNED,
        actorId: DEFAULT_CREW_ACTOR,
        now,
      }),
    });
  }

  private async reserveVisitSoldQuietly(
    plan: CustomerPlanRecord,
    visitId: string,
    schedule: PackageVisitSchedule,
  ): Promise<void> {
    try {
      await this.reserveVisitSold(plan, visitId, schedule);
    } catch (error) {
      this.logger.error({
        event: 'package_visit_sold_capacity_restore_failed',
        visitId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async releaseVisitSoldQuietly(visitId: string): Promise<void> {
    try {
      await this.vendors.releaseVisitCapacity(visitId);
    } catch (error) {
      this.logger.error({
        event: 'package_visit_sold_capacity_release_failed',
        visitId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function previousScheduleRestorable(
  schedule: PackageVisitSchedule | undefined,
): schedule is PackageVisitSchedule {
  return Boolean(schedule?.date && schedule.startTime);
}

function windowSnapshot(visit: PackageVisitRecord) {
  return {
    date: visit.serviceDate,
    ...(visit.visitWindowId ? { visitWindowId: visit.visitWindowId } : {}),
    ...(visit.crewAssignment?.crewId ? { crewId: visit.crewAssignment.crewId } : {}),
  };
}

/** Existing customer privacy policy fallback: first name plus surname initial only. */
function privacySafeName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
}

function endTimeFromStart(startTime: string, durationMinutes: number): string {
  const [hours, minutes] = startTime.split(':').map(Number);
  const total = hours * 60 + minutes + Math.max(1, durationMinutes);
  const endHours = Math.floor(total / 60) % 24;
  const endMinutes = total % 60;
  return `${String(endHours).padStart(2, '0')}:${String(endMinutes).padStart(2, '0')}`;
}

function pathParam(request: LambdaRequest, name: string): string {
  const value = request.pathParameters?.[name]?.trim();
  if (!value) throw new ValidationError(`${name} is required`);
  return value;
}

function requireIdempotency(request: LambdaRequest): string {
  const key = headerValue(request, 'Idempotency-Key');
  if (!key || key.length > 128) {
    throw new ValidationError('Idempotency-Key header is required');
  }
  return key;
}

function sameSchedule(
  current: PackageVisitSchedule,
  next: { date: string; startTime: string; timezone: string; branchId: string },
): boolean {
  return current.date === next.date
    && current.startTime === next.startTime
    && current.timezone === next.timezone
    && current.branchId === next.branchId;
}

function decodeCursor(value: string | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new ValidationError('cursor is invalid');
  }
}

let service: PackageVisitsService;

export function getPackageVisitsService() {
  if (!service) service = new PackageVisitsService();
  return service;
}
