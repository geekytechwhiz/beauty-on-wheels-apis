import { randomUUID } from 'crypto';

import { CAPACITY_CONTRACT_ERROR, ENTITLEMENT_POLICY, type CapacityQuoteRequest } from '@api-hub/event-platform';
import { createChildLogger, createLogger } from '@api-hub/observability';
import {
  BaseError,
  ConditionalWriteConflictError,
  ConflictError,
  EntityIdGenerator,
  ForbiddenError,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';

import { authorizationHeader, headerValue, requireCustomerId } from '../auth/access';
import { assertAdmin, isAdminRequest } from '../auth/admin';
import {
  assertExpectedPrice,
  assertOfferingCommunity,
  assertVehicleOwnership,
  assertVendorEligible,
  communityOfferingEnforcementEnabled
} from '../domain/create-booking';
import {
  assertAutoRenewAllowed,
  assertPackageSellable,
  assertStartDateAllowed,
  billingPeriodEndIso,
  billingPeriodToCadence,
  buildPlanPricingSnapshot,
  chosenServiceDays,
  mapIncludedServices,
  planRequestFingerprint,
  resolvePlanEntitlements,
  resolveVisitWindow,
  selectServiceDays,
  serviceDayFields,
  toAdminPlanResponse,
  toPlanResponse,
  totalVisits,
} from '../domain/customer-plan';
import { planServiceStartDate } from '../domain/visit-recurrence';
import { CAPACITY_ENGINE, CAPACITY_ENGINE_SETTING, capacityV2Config, engineForNewPlans } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';
import {
  CapacityReservationGateway,
  CapacityReservationRejectedError,
  getCapacityReservationGateway,
} from '../integrations/capacity-reservation.client';
import { CatalogPackageGateway, getCatalogPackageGateway } from '../integrations/catalog.client';
import { UserGateway, getUserGateway } from '../integrations/user.client';
import { VehicleGateway, getVehicleGateway } from '../integrations/vehicle.client';
import { VendorGateway, getVendorGateway } from '../integrations/vendor.client';
import {
  CustomerPlansRepository,
  getCustomerPlansRepository,
} from '../repositories/customer-plans.repository';
import {
  type CreateCustomerPlanCommand,
  validateCreateCustomerPlan,
  validateCreatePlanQuote,
  validateUpdateCustomerPlan,
} from '../schemas/customer-plans.schema';
import {
  AdminCustomerPlanListPage,
  CustomerPlanIdempotencyItem,
  CustomerPlanListPage,
  CustomerPlanRecord,
  CustomerPlanResponse,
  VisitDay,
} from '../types/customer-plan.types';
import { getPlanCheckoutV2Service, type PlanCheckoutV2Service } from './plan-checkout-v2.service';
import { getPlanLifecycleService, type PlanLifecycleService } from './plan-lifecycle.service';
import { getPlanRenewalsService, type PlanRenewalsService } from './plan-renewals.service';
import { assertCarHasNoPlan } from './one-plan-per-car';
import { PlanSwitchService } from './plan-switch.service';

import { getPlanScheduleRepository, type PlanScheduleRepository } from '../repositories/plan-schedule.repository';
import type { PlanExceptionRecord } from '../types/plan-schedule.types';
import type { PlanQuoteEntitlement, PlanQuoteRecord, PlanQuoteResponse } from '../types/plan-quote.types';

const baseLogger = createLogger({ service: 'customer-plans-service', redactPII: true });
const PLAN_READ_PARALLEL = 10;

export class CustomerPlansService {
  private readonly logger = createChildLogger(baseLogger, { service: 'CustomerPlansService' });

  constructor(
    private readonly plans: CustomerPlansRepository = getCustomerPlansRepository(),
    private readonly vehicles: VehicleGateway = getVehicleGateway(),
    private readonly vendors: VendorGateway = getVendorGateway(),
    private readonly users: UserGateway = getUserGateway(),
    private readonly packages: CatalogPackageGateway = getCatalogPackageGateway(),
    private readonly capacity: () => CapacityReservationGateway = getCapacityReservationGateway,
    private readonly checkout: () => Pick<PlanCheckoutV2Service, 'disableAutoRenew'> =
      () => getPlanCheckoutV2Service(plans),
    private readonly renewals: () => Pick<PlanRenewalsService, 'view'> = () => getPlanRenewalsService(plans),
    private readonly lifecycle: () => Pick<PlanLifecycleService, 'cancel' | 'changeServiceDays'> = getPlanLifecycleService,
    private readonly exceptions: () => Pick<PlanScheduleRepository, 'listExceptions'> =
      () => getPlanScheduleRepository(() => capacityV2Config().visitGeneration.shards),
    private readonly switches: PlanSwitchService = new PlanSwitchService(plans),
  ) {}

  /**
   * Engine pinned on a new plan. Scoped routing asks Availability's activation
   * registry; a closed scope (migrating, reconciling, paused) refuses the sale,
   * and a routing failure surfaces as a dependency error, never a legacy fallback.
   */
  private async engineFields(communityId: string, vendorId: string): Promise<Pick<CustomerPlanRecord, 'capacityEngine' | 'capacityActivationScopeId' | 'capacityActivationVersion'>> {
    const setting = engineForNewPlans();
    if (setting === CAPACITY_ENGINE_SETTING.V2) return { capacityEngine: CAPACITY_ENGINE.V2 };
    if (setting !== CAPACITY_ENGINE_SETTING.SCOPED) return {};
    const route = await this.capacity().resolveEngine({ communityId, vendorId });
    if (route.engine === 'closed') {
      throw new BookingError('CAPACITY_SALES_CLOSED', 'New subscriptions are temporarily paused in this community', 409, undefined, true);
    }
    if (route.engine === CAPACITY_ENGINE.LEGACY) return {};
    return {
      capacityEngine: CAPACITY_ENGINE.V2,
      ...(route.scopeId ? { capacityActivationScopeId: route.scopeId } : {}),
      ...(route.activationVersion !== undefined ? { capacityActivationVersion: route.activationVersion } : {}),
    };
  }

  /**
   * Creates a PENDING_PAYMENT package plan. Does not reserve Availability slots
   * or require a vendor branch; visitWindowId is a catalog preference the provider
   * coordinates against. Final price comes from the offering vehicle price for
   * the customer's vehicle. Community eligibility is validated against the offering.
   */
  async create(request: LambdaRequest): Promise<CustomerPlanResponse> {
    const customerId = requireCustomerId(request);
    const command = validateCreateCustomerPlan(request);
    const idempotencyKey = headerValue(request, 'Idempotency-Key');
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new ValidationError('Idempotency-Key header is required');
    }
    const hash = planRequestFingerprint(command);
    const authHeader = authorizationHeader(request);

    const existing = await this.plans.getIdempotency(customerId, idempotencyKey);
    if (existing) return this.resume(existing, hash);
    const replacing = command.replacesPlanId
      ? await this.switches.purchase(customerId, { ...command, replacesPlanId: command.replacesPlanId })
      : undefined;
    if (replacing?.existing) return toPlanResponse(replacing.existing);

    const quote = command.quoteId ? await this.usableQuote(command.quoteId, customerId, command) : null;
    const chosenDays = chosenServiceDays(command) ?? (quote ? chosenServiceDays(quote) : undefined);
    if (replacing && quote && quote.startDate !== replacing.startsOn) {
      throw new BookingError('QUOTE_MISMATCH', `The new plan starts on ${replacing.startsOn}; request a quote for that day`, 409, 'quoteId', false);
    }
    const requestedStartDate = replacing?.startsOn ?? quote?.startDate ?? command.requestedStartDate;

    const { vehicle, catalogPackage, vendorId, visitWindow, offeredServiceDays, pricingSnapshot } = await this.resolvePurchase(
      { ...command, preferredServiceDays: chosenDays, requestedStartDate },
      customerId,
      authHeader,
    );
    if (command.packageVersion !== undefined && catalogPackage.version !== command.packageVersion) {
      throw new BookingError('PACKAGE_VERSION_MISMATCH', 'Package terms changed; refresh and retry', 409, 'packageVersion', false);
    }
    await assertCarHasNoPlan(this.plans, {
      customerId, vehicleId: command.vehicleId, billingPeriod: catalogPackage.billingPeriod, requestedStartDate, replacesPlanId: command.replacesPlanId,
    });
    assertExpectedPrice(command.expectedPrice, pricingSnapshot);
    // The price was first shown up to a month ago, so a switch always has to name the current one.
    if (replacing && (command.expectedPrice.totalMinor !== pricingSnapshot.totalMinor
      || command.expectedPrice.currency.toUpperCase() !== pricingSnapshot.currency.toUpperCase())) {
      throw new BookingError('PRICE_MISMATCH', 'The price of the new plan changed; refresh and confirm it', 409, 'expectedPrice', false);
    }
    if (quote && (catalogPackage.version !== quote.packageVersion
      || pricingSnapshot.totalMinor !== quote.totalMinor
      || pricingSnapshot.currency !== quote.currency
      || vehicle.vehicleType !== quote.vehicleType)) {
      throw new BookingError('QUOTE_VERSION_CONFLICT', 'Package terms changed since the quote; request a new quote', 409, 'quoteId', false);
    }
    const engine = await this.engineFields(command.location.communityId, vendorId);
    if (quote && engine.capacityEngine !== CAPACITY_ENGINE.V2) {
      throw new BookingError('QUOTE_VERSION_CONFLICT', 'Scheduling changed since the quote; request a new quote', 409, 'quoteId', false);
    }

    const entitlements = resolvePlanEntitlements(catalogPackage);
    const now = new Date().toISOString();
    const total = totalVisits(entitlements);
    const vehicleDisplayName = [vehicle.brand, vehicle.model].filter((part) => part?.trim()).join(' ');
    const registration = vehicle.registrationNumber?.trim().toUpperCase();
    const record: CustomerPlanRecord = {
      planId: EntityIdGenerator.PlanId(),
      customerId,
      vendorId,
      packageId: command.offeringId,
      offeringId: command.offeringId,
      packageName: catalogPackage.name,
      vehicleId: command.vehicleId,
      vehicleType: vehicle.vehicleType,
      ...(registration ? { vehicleRegistrationNumber: registration } : {}),
      ...(vehicleDisplayName ? { vehicleDisplayName } : {}),
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      billingPeriod: catalogPackage.billingPeriod,
      cadence: billingPeriodToCadence(catalogPackage.billingPeriod),
      remainingVisits: total,
      entitlements,
      includedServices: mapIncludedServices(catalogPackage),
      visitWindowId: command.visitWindowId,
      visitWindow,
      location: command.location,
      pricingSnapshot,
      autoRenew: command.autoRenew === true,
      ...serviceDayFields(chosenDays),
      ...(offeredServiceDays.length > 0 ? { offeredServiceDays } : {}),
      ...(requestedStartDate ? { requestedStartDate } : {}),
      ...(replacing ? { replacesPlanId: replacing.current.planId } : {}),
      ...(quote
        ? {
            quoteId: quote.quoteId,
            quotedSchedule: quote.occurrences
              .filter((entry) => entry.billingCycle === 1)
              .map(({ serviceId, serviceDate }) => ({ serviceId, serviceDate })),
          }
        : {}),
      ...(catalogPackage.validityDays === undefined
        ? {}
        : { validityDays: catalogPackage.validityDays }),
      scheduleState: 'NONE',
      visitProgress: {
        totalVisits: total,
        remainingVisits: total,
        completedVisits: 0,
        cancelledVisits: 0,
        missedVisits: 0,
        scheduledVisits: 0,
        unscheduledVisits: total,
        inProgressVisits: 0,
        blockedVisits: 0,
      },
      version: 1,
      createdAt: now,
      updatedAt: now,
      ...engine,
    };

    try {
      if (replacing) {
        const { current } = replacing;
        await this.plans.createPlan(record, hash, idempotencyKey, {
          next: { ...current, pendingSwitch: { ...current.pendingSwitch!, successorPlanId: record.planId }, updatedAt: now, version: current.version + 1 },
          expectedVersion: current.version,
        });
      } else {
        await this.plans.createPlan(record, hash, idempotencyKey);
      }
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const replay = await this.plans.getIdempotency(customerId, idempotencyKey);
        if (replay) return this.resume(replay, hash);
        if (quote) throw quoteAlreadyUsed();
        throw new ConflictError('The plan request was processed concurrently; retry with the same idempotency key');
      }
      throw error;
    }

    this.logger.info({
      event: 'customer_plan_created',
      planId: record.planId,
      offeringId: record.offeringId,
      visitWindowId: record.visitWindowId,
      communityId: record.location.communityId,
      autoRenew: record.autoRenew,
    });
    return toPlanResponse(record);
  }

  /**
   * Dated schedule for a package before purchase. Uses the same Availability
   * planner as checkout and stores the answer for a few minutes; no capacity is held.
   */
  async createQuote(request: LambdaRequest): Promise<PlanQuoteResponse> {
    const customerId = requireCustomerId(request);
    const command = validateCreatePlanQuote(request);
    const communityId = command.location.communityId;
    const { vehicle, catalogPackage, vendorId, visitWindow, offeredServiceDays: offeredDays, pricingSnapshot, startDate } = await this.resolvePurchase(
      { ...command, packageId: command.offeringId },
      customerId,
      authorizationHeader(request),
    );
    const engine = await this.engineFields(communityId, vendorId);
    if (engine.capacityEngine !== CAPACITY_ENGINE.V2) {
      throw new BookingError('QUOTE_NOT_SUPPORTED', 'Dated schedule quotes are not available in this community yet', 409, 'location.communityId', false);
    }
    const ask: CapacityQuoteRequest = {
      communityId,
      offeringId: command.offeringId,
      ...(catalogPackage.version !== undefined ? { offeringRevision: catalogPackage.version } : {}),
      vehicleType: vehicle.vehicleType,
      visitWindowId: command.visitWindowId,
      planningStartDate: startDate,
      autoRenew: command.autoRenew,
      ...(chosenServiceDays(command) ? { preferredDays: chosenServiceDays(command) } : {}),
    };
    const planned = await this.capacity().quote(ask).catch((error: unknown) =>
      this.rejectWithAlternatives(error, ask, offeredDays));
    // A package that leaves the days open gets them here, and the purchase then keeps exactly these.
    const plannedDays = planned.visitWindow.preferredDays as VisitDay[];
    const days = chosenServiceDays(command)
      ?? (plannedDays.length > 0 && plannedDays.length < offeredDays.length ? plannedDays : undefined);
    const now = new Date();
    const record: PlanQuoteRecord = {
      quoteId: `QT-${randomUUID()}`,
      customerId,
      offeringId: command.offeringId,
      packageName: catalogPackage.name,
      packageVersion: planned.offeringRevision,
      vendorId,
      vehicleId: command.vehicleId,
      vehicleType: vehicle.vehicleType,
      communityId,
      visitWindow: selectServiceDays(visitWindow, days),
      ...serviceDayFields(days),
      services: mapIncludedServices(catalogPackage).map(({ name, serviceKey, visitsPerPeriod, recurrence }) => ({
        name, visitsPerPeriod, ...(serviceKey ? { serviceKey } : {}), ...(recurrence ? { recurrence } : {}),
      })),
      autoRenew: command.autoRenew,
      totalMinor: pricingSnapshot.totalMinor,
      currency: pricingSnapshot.currency,
      billingPeriod: catalogPackage.billingPeriod,
      timezone: planned.timezone,
      startDate: planned.planningStartDate,
      billingCycles: planned.billingCycles,
      occurrences: planned.occurrences,
      createdAt: now.toISOString(),
      validUntil: new Date(now.getTime() + capacityV2Config().quoteTtlSeconds * 1000).toISOString(),
    };
    await this.plans.createQuote(record);
    this.logger.info({
      event: 'customer_plan_quote_created',
      quoteId: record.quoteId,
      offeringId: record.offeringId,
      communityId,
      visits: record.occurrences.length,
    });
    return toQuoteResponse(record);
  }

  /** Adds the other days of the window that can be booked now, so the customer can switch instead of failing. */
  private async rejectWithAlternatives(error: unknown, ask: CapacityQuoteRequest, offeredDays: readonly VisitDay[]): Promise<never> {
    // Other combinations of several days are not searched; leaving the choice open finds one.
    const chosen = ask.preferredDays?.length === 1 ? ask.preferredDays[0] : undefined;
    if (!chosen || !(error instanceof CapacityReservationRejectedError) || !SCHEDULE_REFUSALS.has(error.rejection.code)) throw error;
    const others = offeredDays.filter((day) => day !== chosen);
    const checks = await Promise.allSettled(others.map((day) => this.capacity().quote({ ...ask, preferredDays: [day] })));
    const feasible = others.filter((_day, index) => checks[index].status === 'fulfilled');
    if (feasible.length === 0) throw error;
    throw new BaseError(
      `No capacity on ${chosen}. Available instead: ${feasible.join(', ')}`,
      409,
      error.code,
      feasible.map((day) => ({ code: 'ALTERNATIVE_SERVICE_DAY', field: 'preferredServiceDay', message: day })),
      { retryable: false },
    );
  }

  /** Turns auto-renewal off. Paid visits are untouched; reserved future cycles are released. */
  async disableAutoRenew(request: LambdaRequest): Promise<CustomerPlanResponse> {
    const customerId = requireCustomerId(request);
    const plan = await this.requireOwnedPlan(request, customerId);
    if (!plan.autoRenew) return toPlanResponse(plan);
    if (plan.capacityEngine !== CAPACITY_ENGINE.V2) {
      throw new BookingError('AUTO_RENEW_CHANGE_NOT_SUPPORTED', 'Auto-renewal of this plan can only be changed by support', 409, 'planId', false);
    }
    const updated = await this.checkout().disableAutoRenew(plan);
    this.logger.info({ event: 'customer_plan_auto_renew_disabled', planId: plan.planId });
    return toPlanResponse(updated);
  }

  /** Ends a plan or changes its service days. The owner, or a platform admin on the customer's behalf. */
  async update(request: LambdaRequest): Promise<CustomerPlanResponse> {
    const admin = isAdminRequest(request) ? assertAdmin(request) : undefined;
    const customerId = admin ? undefined : requireCustomerId(request);
    const command = validateUpdateCustomerPlan(request);
    const plan = await this.requireOwnedPlan(request, customerId);
    if ('switchTo' in command) return this.withSwitch(await this.changePackage(request, plan, command.switchTo));
    const updated = 'status' in command
      ? await this.lifecycle().cancel(plan, admin ? { type: 'admin', id: admin } : { type: 'customer', id: customerId! }, command.reason)
      : await this.lifecycle().changeServiceDays(plan, command.preferredServiceDays);
    return toPlanResponse(updated);
  }

  /** The target is checked like a purchase today; it is checked again, with its price, when it is bought. */
  private async changePackage(
    request: LambdaRequest,
    plan: CustomerPlanRecord,
    target: { offeringId: string; visitWindowId: string; preferredServiceDays?: VisitDay[] } | null,
  ): Promise<CustomerPlanRecord> {
    if (!target) return this.switches.undo(plan);
    const { catalogPackage, pricingSnapshot } = await this.resolvePurchase(
      { ...target, packageId: target.offeringId, vehicleId: plan.vehicleId, location: plan.location as PurchaseCommand['location'], autoRenew: false },
      plan.customerId,
      authorizationHeader(request),
    );
    if (catalogPackage.billingPeriod === 'oneTime') {
      throw new BookingError('SWITCH_TARGET_NOT_A_PLAN', 'A car can only switch to a recurring plan', 409, 'switchTo.offeringId', false);
    }
    return this.switches.request(plan, {
      offeringId: target.offeringId,
      packageName: catalogPackage.name,
      visitWindowId: target.visitWindowId,
      ...(target.preferredServiceDays ? { preferredServiceDays: target.preferredServiceDays } : {}),
      totalMinor: pricingSnapshot.totalMinor,
      currency: pricingSnapshot.currency,
    });
  }

  private async withSwitch(plan: CustomerPlanRecord): Promise<CustomerPlanResponse> {
    const view = await this.switches.view(plan);
    return { ...toPlanResponse(plan), ...(view ? { switch: view } : {}) };
  }

  private async requireOwnedPlan(request: LambdaRequest, customerId: string | undefined): Promise<CustomerPlanRecord> {
    const planId = request.pathParameters?.planId?.trim();
    if (!planId) throw new ValidationError('planId is required');
    const plan = await this.plans.getPlan(planId);
    if (!plan) throw new NotFoundError(`Plan with ID ${planId} not found`);
    if (customerId !== undefined && plan.customerId !== customerId) {
      throw new ForbiddenError('Not authorized to access this plan');
    }
    return plan;
  }

  /** Everything a quote and a purchase must agree on, always resolved server-side. */
  private async resolvePurchase(
    command: PurchaseCommand,
    customerId: string,
    authHeader: string | undefined,
  ) {
    const [vehicle, catalogPackage] = await Promise.all([
      this.vehicles.getVehicle(command.vehicleId, authHeader),
      this.packages.getPackage({
        packageId: command.offeringId,
        vendorId: command.vendorId,
        communityId: command.location.communityId,
        authorizationHeader: authHeader,
      }),
    ]);

    const vendorId = command.vendorId ?? catalogPackage.fulfilmentVendorIds?.[0];
    if (!vendorId) throw new BookingError('PACKAGE_NOT_AVAILABLE', 'Package has no available fulfilment partner', 409, 'packageId', false);
    const eligibility = await this.vendors.getCheckoutEligibility(vendorId);

    assertVehicleOwnership(vehicle, customerId, command.vehicleId);
    assertVendorEligible(eligibility.vendor, vendorId);
    assertPackageSellable(catalogPackage, { ...command, vendorId });
    assertAutoRenewAllowed(catalogPackage, command.autoRenew);
    assertOfferingCommunity({
      enforced: communityOfferingEnforcementEnabled(),
      fulfilmentType: command.location.fulfilmentType,
      communityId: command.location.communityId,
      communities: catalogPackage.communities,
    });
    const offeredWindow = resolveVisitWindow(catalogPackage, command.visitWindowId);
    const visitWindow = selectServiceDays(offeredWindow, chosenServiceDays(command));
    const today = planServiceStartDate(new Date().toISOString(), visitWindow.timezone);
    // The server picks the start of a switched plan, and may sell it further ahead than a customer may choose.
    const { maxFutureStartDays, planSwitchLeadDays } = capacityV2Config();
    assertStartDateAllowed(command.requestedStartDate, today, command.replacesPlanId ? Math.max(maxFutureStartDays, planSwitchLeadDays) : maxFutureStartDays);
    return {
      vehicle,
      catalogPackage,
      vendorId,
      visitWindow,
      offeredServiceDays: offeredWindow.preferredDays ?? [],
      pricingSnapshot: buildPlanPricingSnapshot(catalogPackage, vehicle.vehicleType),
      startDate: command.requestedStartDate ?? today,
    };
  }

  /** Another customer's quote is reported as missing, so quote ids reveal nothing. */
  private async usableQuote(quoteId: string, customerId: string, command: CreateCustomerPlanCommand): Promise<PlanQuoteRecord> {
    const quote = await this.plans.getQuote(quoteId);
    if (!quote || quote.customerId !== customerId) {
      throw new BookingError('QUOTE_NOT_FOUND', 'Quote not found', 404, 'quoteId', false);
    }
    if (quote.planId) throw quoteAlreadyUsed();
    if (Date.parse(quote.validUntil) <= Date.now()) {
      throw new BookingError('QUOTE_EXPIRED', 'Quote expired; request a new quote', 409, 'quoteId', false);
    }
    const mismatch = ([
      ['offeringId', quote.offeringId !== command.offeringId],
      ['vehicleId', quote.vehicleId !== command.vehicleId],
      ['location.communityId', quote.communityId !== command.location.communityId],
      ['visitWindowId', quote.visitWindow.visitWindowId !== command.visitWindowId],
      ['autoRenew', quote.autoRenew !== command.autoRenew],
      ['preferredServiceDay', chosenServiceDays(command) !== undefined && chosenServiceDays(command)!.join() !== (chosenServiceDays(quote) ?? []).join()],
      ['requestedStartDate', command.requestedStartDate !== undefined && command.requestedStartDate !== quote.startDate],
    ] as const).find(([, differs]) => differs);
    if (mismatch) {
      throw new BookingError('QUOTE_MISMATCH', `${mismatch[0]} differs from the quote`, 409, mismatch[0], false);
    }
    return quote;
  }

  /**
   * Lists only the authenticated customer's plans, newest first.
   * Filters apply in memory on the full customer partition first; limit/cursor
   * then paginate the filtered set so pages never skip matching plans.
   */
  async list(request: LambdaRequest): Promise<CustomerPlanListPage> {
    const customerId = requireCustomerId(request);
    const query = planListQuery(request);
    const status = query.status?.trim();
    const vendorId = query.vendorId?.trim();
    const offeringId = (query.offeringId ?? query.packageId)?.trim();
    const communityId = query.communityId?.trim();
    const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 100);
    const offset = decodePlanListCursor(query.cursor);

    const filtered = (await this.plans.listCustomerPlans(customerId))
      .filter((plan) => plan.customerId === customerId)
      .filter((plan) => !status || plan.status === status)
      .filter((plan) => !vendorId || plan.vendorId === vendorId)
      .filter((plan) => !offeringId || plan.offeringId === offeringId || plan.packageId === offeringId)
      .filter((plan) => !communityId || plan.location?.communityId === communityId);

    const items = await Promise.all(filtered.slice(offset, offset + limit).map((plan) => this.withSwitch(plan)));
    const nextOffset = offset + items.length;
    const hasMore = nextOffset < filtered.length;
    return {
      items,
      hasMore,
      ...(hasMore ? { nextCursor: encodePlanListCursor(nextOffset) } : {}),
    };
  }

  async get(request: LambdaRequest): Promise<CustomerPlanResponse> {
    const customerId = requireCustomerId(request);
    const plan = await this.requireOwnedPlan(request, customerId);
    const renewal = await this.renewals().view(plan);
    return { ...(await this.withSwitch(plan)), ...(renewal ? { renewal } : {}) };
  }

  /**
   * Platform admin global plan list via sparse GSI2 PLAN_LIST.
   * Filters may require reading multiple Dynamo pages so the returned page
   * is filled to `limit` (or exhausted) without a misleading nextCursor.
   */
  async listAdmin(request: LambdaRequest): Promise<AdminCustomerPlanListPage> {
    const adminId = assertAdmin(request);
    const query = planListQuery(request);
    const status = query.status?.trim();
    const vendorId = query.vendorId?.trim();
    const offeringId = (query.offeringId ?? query.packageId)?.trim();
    const communityId = query.communityId?.trim();
    const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 100);
    if (query.exceptions !== undefined) return this.listPlansNeedingAttention(query, { vendorId, communityId, limit });
    let exclusiveStartKey = decodeAdminPlanListCursor(query.cursor);

    const items: AdminCustomerPlanListPage['items'] = [];
    let nextCursor: string | undefined;
    const maxReads = 8;

    for (let read = 0; read < maxReads && items.length < limit; read += 1) {
      const page = await this.plans.listAllPlansPage({
        limit: Math.max(limit * 2, 50),
        ...(exclusiveStartKey ? { exclusiveStartKey } : {}),
      });

      for (let index = 0; index < page.items.length; index += 1) {
        const { record, resumeKey } = page.items[index];
        if (status && record.status !== status) continue;
        if (vendorId && record.vendorId !== vendorId) continue;
        if (
          offeringId
          && record.offeringId !== offeringId
          && record.packageId !== offeringId
        ) {
          continue;
        }
        if (communityId && record.location?.communityId !== communityId) continue;

        items.push(toAdminPlanResponse(record));
        if (items.length >= limit) {
          const moreInPage = index < page.items.length - 1;
          nextCursor = moreInPage
            ? encodeAdminPlanListCursor(resumeKey)
            : encodeAdminPlanListCursor(page.lastEvaluatedKey);
          break;
        }
      }

      if (items.length >= limit) break;
      if (!page.lastEvaluatedKey) {
        nextCursor = undefined;
        break;
      }
      exclusiveStartKey = page.lastEvaluatedKey;
      nextCursor = encodeAdminPlanListCursor(page.lastEvaluatedKey);
    }

    this.logger.info({
      event: 'admin_customer_plans_listed',
      adminId,
      status,
      vendorId,
      offeringId,
      communityId,
      count: items.length,
      hasMore: Boolean(nextCursor),
    });

    return {
      items,
      hasMore: Boolean(nextCursor),
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  /** Plans with an open operational exception, oldest exception first. A page may hold fewer plans than `limit`. */
  private async listPlansNeedingAttention(
    query: Record<string, string | undefined>,
    filter: { vendorId?: string; communityId?: string; limit: number },
  ): Promise<AdminCustomerPlanListPage> {
    if (query.exceptions !== 'open') throw new ValidationError('exceptions must be open');
    const startKey = decodeAdminPlanListCursor(query.cursor);
    const page = await this.exceptions().listExceptions({ status: 'open', limit: filter.limit, ...(startKey ? { startKey } : {}) });
    const byPlan = new Map<string, PlanExceptionRecord[]>();
    for (const item of page.items) {
      if (filter.vendorId && item.vendorId !== filter.vendorId) continue;
      if (filter.communityId && item.communityId !== filter.communityId) continue;
      byPlan.set(item.planId, [...(byPlan.get(item.planId) ?? []), item]);
    }
    const planIds = [...byPlan.keys()];
    const items: AdminCustomerPlanListPage['items'] = [];
    for (let i = 0; i < planIds.length; i += PLAN_READ_PARALLEL) {
      const plans = await Promise.all(planIds.slice(i, i + PLAN_READ_PARALLEL).map((planId) => this.plans.getPlan(planId)));
      items.push(...plans.flatMap((plan) => (plan ? [{ ...toAdminPlanResponse(plan), openExceptions: byPlan.get(plan.planId) }] : [])));
    }
    const nextCursor = encodeAdminPlanListCursor(page.lastEvaluatedKey);
    return { items, hasMore: Boolean(nextCursor), ...(nextCursor ? { nextCursor } : {}) };
  }

  /**
   * Anchors billing to the server-recorded start of the first job.
   * Called when the linked booking transitions to IN_PROGRESS.
   */
  async markFirstJobStarted(planId: string, firstJobId: string, startedAt: string): Promise<CustomerPlanRecord | null> {
    const plan = await this.plans.getPlan(planId);
    if (!plan) return null;
    if (plan.firstJobId && plan.firstJobId !== firstJobId) {
      throw new BookingError(
        'FIRST_JOB_MISMATCH',
        'Booking is not the first job linked to this plan',
        409,
        'firstJobId',
        false,
      );
    }
    if (plan.status === 'ACTIVE' && plan.billingPeriodStart) {
      return plan;
    }
    if (plan.paymentStatus !== 'PAID') {
      throw new BookingError('PLAN_NOT_PAID', 'Plan must be paid before the first job can start billing', 409);
    }
    const next: CustomerPlanRecord = {
      ...plan,
      status: plan.cancellation ? plan.status : 'ACTIVE',
      firstJobId: firstJobId,
      billingPeriodStart: startedAt,
      billingPeriodEnd: billingPeriodEndIso(startedAt, plan.billingPeriod),
      updatedAt: startedAt,
      version: plan.version + 1,
      // autoRenew is stored as selected; V2 renewals are run by PlanRenewalsService.
      autoRenew: plan.autoRenew === true,
    };
    return this.plans.savePlan(next, plan.version);
  }

  private async resume(record: CustomerPlanIdempotencyItem, hash: string): Promise<CustomerPlanResponse> {
    if (record.requestHash !== hash) {
      throw new BookingError(
        'IDEMPOTENCY_CONFLICT',
        'Idempotency key was already used for a different plan request',
        409,
        'Idempotency-Key',
      );
    }
    const plan = await this.plans.getPlan(record.planId);
    if (!plan) throw new NotFoundError(`Plan with ID ${record.planId} not found`);
    return toPlanResponse(plan);
  }
}

type PurchaseCommand = Pick<
  CreateCustomerPlanCommand,
  'offeringId' | 'packageId' | 'vehicleId' | 'location' | 'visitWindowId' | 'autoRenew' | 'vendorId' | 'preferredServiceDay' | 'preferredServiceDays' | 'requestedStartDate' | 'replacesPlanId'
>;

/** Refusals another day of the same window may avoid. */
const SCHEDULE_REFUSALS: ReadonlySet<string> = new Set([
  CAPACITY_CONTRACT_ERROR.CAPACITY_UNAVAILABLE,
  'CAPACITY_HORIZON_INSUFFICIENT',
  'RECURRENCE_INFEASIBLE',
]);

function quoteAlreadyUsed(): BookingError {
  return new BookingError('QUOTE_ALREADY_USED', 'Quote was already used for a plan; request a new quote', 409, 'quoteId', false);
}

/** Counted from the dates themselves, so the promise and the schedule cannot differ. */
function quoteEntitlements(record: PlanQuoteRecord): PlanQuoteEntitlement[] {
  const counts = new Map<string, number>();
  for (const { billingCycle, serviceId } of record.occurrences) {
    if (billingCycle === 1) counts.set(serviceId, (counts.get(serviceId) ?? 0) + 1);
  }
  return [...counts].map(([serviceKey, visitsInBillingCycle]) => {
    const service = record.services?.find((item) => (item.serviceKey ?? item.name) === serviceKey);
    const rule = service?.recurrence;
    return {
      serviceKey,
      name: service?.name ?? serviceKey,
      entitlementPolicy: rule?.entitlementPolicy ?? ENTITLEMENT_POLICY.FIXED_PER_BILLING_CYCLE,
      visitsInBillingCycle,
      ...(rule ? { recurrence: { visitsPerWeek: rule.visitsPerWeek, everyWeeks: rule.interval } } : {}),
    };
  });
}

function toQuoteResponse(record: PlanQuoteRecord): PlanQuoteResponse {
  const scheduleFor = (billingCycle: number) => record.occurrences
    .filter((entry) => entry.billingCycle === billingCycle)
    .sort((left, right) => left.serviceDate.localeCompare(right.serviceDate) || left.serviceId.localeCompare(right.serviceId))
    .map((entry, index) => ({
      sequence: index + 1,
      serviceKey: entry.serviceId,
      serviceDate: entry.serviceDate,
      durationMinutes: entry.durationMinutes,
    }));
  const [paid, ...renewals] = record.billingCycles;
  return {
    quoteId: record.quoteId,
    offeringId: record.offeringId,
    packageVersion: record.packageVersion,
    communityId: record.communityId,
    vehicleId: record.vehicleId,
    vehicleType: record.vehicleType,
    visitWindow: record.visitWindow,
    ...serviceDayFields(chosenServiceDays(record)),
    entitlements: quoteEntitlements(record),
    autoRenew: record.autoRenew,
    totalMinor: record.totalMinor,
    currency: record.currency,
    billingPeriod: record.billingPeriod,
    timezone: record.timezone,
    billingCycle: { startDate: paid.startDate, endDateExclusive: paid.endDateExclusive },
    schedule: scheduleFor(paid.billingCycle),
    renewalPreview: renewals.map((cycle) => ({ ...cycle, schedule: scheduleFor(cycle.billingCycle) })),
    availabilityStatus: 'available',
    reservationRequired: true,
    expiresAt: record.validUntil,
  };
}

function planListQuery(request: LambdaRequest): Record<string, string | undefined> {
  return {
    ...(request.params ?? {}),
    ...(request.queryStringParameters ?? {}),
    ...((request.event as { queryStringParameters?: Record<string, string | undefined> } | undefined)
      ?.queryStringParameters ?? {}),
  } as Record<string, string | undefined>;
}

/** Offset cursor over the already-filtered customer plan list (no Dynamo keyset). */
function encodePlanListCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, offset }), 'utf8').toString('base64url');
}

function decodePlanListCursor(cursor: string | undefined): number {
  if (!cursor?.trim()) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { v?: number; offset?: unknown };
    if (parsed.v !== 1 || typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
      throw new ValidationError('cursor is invalid');
    }
    return parsed.offset;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError('cursor is invalid');
  }
}

/** Dynamo keyset cursor for admin PLAN_LIST queries. */
function encodeAdminPlanListCursor(key: Record<string, unknown> | undefined): string | undefined {
  if (!key || Object.keys(key).length === 0) return undefined;
  return Buffer.from(JSON.stringify({ v: 1, key }), 'utf8').toString('base64url');
}

function decodeAdminPlanListCursor(cursor: string | undefined): Record<string, unknown> | undefined {
  if (!cursor?.trim()) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      v?: number;
      key?: Record<string, unknown>;
    };
    if (parsed.v !== 1 || !parsed.key || typeof parsed.key !== 'object' || Array.isArray(parsed.key)) {
      throw new ValidationError('cursor is invalid');
    }
    return parsed.key;
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError('cursor is invalid');
  }
}

let service: CustomerPlansService;

export function getCustomerPlansService() {
  if (!service) service = new CustomerPlansService();
  return service;
}
