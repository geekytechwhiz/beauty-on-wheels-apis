import { createChildLogger, createLogger } from '@api-hub/observability';
import {
  ConditionalWriteConflictError,
  ConflictError,
  EntityIdGenerator,
  ForbiddenError,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';

import { authorizationHeader, headerValue, requireCustomerId } from '../auth/access';
import { assertAdmin } from '../auth/admin';
import {
  assertExpectedPrice,
  assertOfferingCommunity,
  assertVehicleOwnership,
  assertVendorEligible,
  communityOfferingEnforcementEnabled
} from '../domain/create-booking';
import {
  assertPackageSellable, 
  billingPeriodEndIso,
  billingPeriodToCadence,
  buildPlanPricingSnapshot,
  mapIncludedServices,
  planRequestFingerprint,
  resolvePlanEntitlements,
  resolveVisitWindow,
  toAdminPlanResponse,
  toPlanResponse,
  totalVisits,
} from '../domain/customer-plan';
import { CAPACITY_ENGINE, CAPACITY_ENGINE_SETTING, engineForNewPlans } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';
import { CapacityReservationGateway, getCapacityReservationGateway } from '../integrations/capacity-reservation.client';
import { CatalogPackageGateway, getCatalogPackageGateway } from '../integrations/catalog.client';
import { UserGateway, getUserGateway } from '../integrations/user.client';
import { VehicleGateway, getVehicleGateway } from '../integrations/vehicle.client';
import { VendorGateway, getVendorGateway } from '../integrations/vendor.client';
import {
  CustomerPlansRepository,
  getCustomerPlansRepository,
} from '../repositories/customer-plans.repository';
import { validateCreateCustomerPlan } from '../schemas/customer-plans.schema';
import {
  AdminCustomerPlanListPage,
  CustomerPlanIdempotencyItem,
  CustomerPlanListPage,
  CustomerPlanRecord,
  CustomerPlanResponse,
} from '../types/customer-plan.types';

const baseLogger = createLogger({ service: 'customer-plans-service', redactPII: true });

export class CustomerPlansService {
  private readonly logger = createChildLogger(baseLogger, { service: 'CustomerPlansService' });

  constructor(
    private readonly plans: CustomerPlansRepository = getCustomerPlansRepository(),
    private readonly vehicles: VehicleGateway = getVehicleGateway(),
    private readonly vendors: VendorGateway = getVendorGateway(),
    private readonly users: UserGateway = getUserGateway(),
    private readonly packages: CatalogPackageGateway = getCatalogPackageGateway(),
    private readonly capacity: () => CapacityReservationGateway = getCapacityReservationGateway,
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

    const [vehicle,  catalogPackage] = await Promise.all([
      this.vehicles.getVehicle(command.vehicleId, authHeader),
      // this.users.getProfile(customerId, authHeader),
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
    // assertLocation(command, eligibility.vendor, profile);
    assertPackageSellable(catalogPackage, { ...command, vendorId });
    if (command.packageVersion !== undefined && catalogPackage.version !== command.packageVersion) {
      throw new BookingError('PACKAGE_VERSION_MISMATCH', 'Package terms changed; refresh and retry', 409, 'packageVersion', false);
    }
    assertOfferingCommunity({
      enforced: communityOfferingEnforcementEnabled(),
      fulfilmentType: command.location.fulfilmentType,
      communityId: command.location.communityId,
      communities: catalogPackage.communities,
    });
    const visitWindow = resolveVisitWindow(catalogPackage, command.visitWindowId);
    const pricingSnapshot = buildPlanPricingSnapshot(catalogPackage, vehicle.vehicleType);
    assertExpectedPrice(command.expectedPrice, pricingSnapshot);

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
      ...(await this.engineFields(command.location.communityId, vendorId)),
    };

    try {
      await this.plans.createPlan(record, hash, idempotencyKey);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const replay = await this.plans.getIdempotency(customerId, idempotencyKey);
        if (replay) return this.resume(replay, hash);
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
      .filter((plan) => !communityId || plan.location?.communityId === communityId)
      .map(toPlanResponse);

    const items = filtered.slice(offset, offset + limit);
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
    const planId = request.pathParameters?.planId?.trim();
    if (!planId) throw new ValidationError('planId is required');
    const plan = await this.plans.getPlan(planId);
    if (!plan) throw new NotFoundError(`Plan with ID ${planId} not found`);
    if (plan.customerId !== customerId) {
      throw new ForbiddenError('Not authorized to access this plan');
    }
    return toPlanResponse(plan);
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
      status: 'ACTIVE',
      firstJobId: firstJobId,
      billingPeriodStart: startedAt,
      billingPeriodEnd: billingPeriodEndIso(startedAt, plan.billingPeriod),
      updatedAt: startedAt,
      version: plan.version + 1,
      // autoRenew is stored as selected; renewal execution is out of scope here.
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
