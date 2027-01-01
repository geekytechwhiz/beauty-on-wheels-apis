import { randomUUID } from 'crypto';

import {
  BusinessRuleError,
  EntityIdGenerator,
  ConditionalWriteConflictError,
  ForbiddenError,
  LambdaRequest,
  NotFoundError,
  ValidationError,
} from '@api-hub/utils';
import { createChildLogger, createLogger } from '@api-hub/observability';

import { headerValue, requireCustomerId } from '../auth/access';
import { assertProviderAmountMatches, toProviderMinor } from '../domain/money';
import { resolveVisitWindow } from '../domain/customer-plan';
import { legacyActivationOutbox, paymentFailedOutbox } from '../domain/plan-billing-events';
import { buildFirstJobBooking } from '../domain/package-first-job';
import {
  computeVisitProgress,
  materializePackageVisits,
  planVisitSlotDemand,
  validityEndsAt,
} from '../domain/package-visit';
import { normalizeVisitDay } from '../domain/visit-recurrence';
import { BookingError } from '../errors';
import {
  CatalogPackageGateway,
  getCatalogPackageGateway,
} from '../integrations/catalog.client';
import { getRazorpayGateway } from '../integrations/razorpay.client';
import { CAPACITY_ENGINE, CAPACITY_ENGINE_SETTING, engineForNewPlans } from '../configs/capacity-v2.config';
import { CapacityReservationGateway, getCapacityReservationGateway } from '../integrations/capacity-reservation.client';
import { CHECKOUT_METRIC, recordCheckoutMetric } from './checkout-metrics';
import { getPlanCheckoutV2Service, PlanCheckoutV2Service } from './plan-checkout-v2.service';
import { DefaultCrewService } from './default-crew.service';
import { assertCarHasNoPlan } from './one-plan-per-car';
import { getPlanRenewalsService, PlanRenewalsService } from './plan-renewals.service';
import { PAYMENT_CAPTURE_SOURCE } from '../types/plan-checkout.types';
import { getVendorGateway, VendorGateway } from '../integrations/vendor.client';
import {
  BookingsRepository,
  getBookingsRepository,
} from '../repositories/bookings.repository';
import {
  CustomerPlansRepository,
  getCustomerPlansRepository,
} from '../repositories/customer-plans.repository';
import { CustomerPlanRecord, PlanPaymentRecord } from '../types/customer-plan.types';
import { pathId, resolveProvider, sandboxEnabled } from './payments.service';

const baseLogger = createLogger({ service: 'customer-plan-payments-service', redactPII: true });
const PAYMENT_TTL_MS = 15 * 60 * 1000;
/** Longer than any function that activates a plan may run. */
const ACTIVATION_LEASE_MS = 60 * 1000;

/** Internal V2 attempt bookkeeping that never leaves the service. */
type InternalAttemptField =
  | 'customerId'
  | 'idempotencyKey'
  | 'providerPaymentId'
  | 'version'
  | 'manifestId'
  | 'manifestChecksum'
  | 'reservationId'
  | 'checkoutDueAt'
  | 'paymentOrderRequestedAt'
  | 'captureSource'
  | 'lastErrorCode'
  | 'recoveryAttempts'
  | 'capacityEngine';

export type CustomerPlanPaymentResponse = Omit<PlanPaymentRecord, InternalAttemptField> & {
  sandboxEnabled: boolean;
};

/**
 * Plan payments mirror booking payments (initiate / get / sandbox-complete /
 * provider confirm). The amount always comes from the plan pricing snapshot.
 * A successful payment marks the plan paid, links the first provider-coordinated
 * job, and leaves the plan AWAITING_FIRST_JOB until that job starts.
 * A failed, cancelled, or expired payment leaves the plan PENDING_PAYMENT so
 * the customer can retry with a new Idempotency-Key.
 */
export class CustomerPlanPaymentsService {
  private readonly logger = createChildLogger(baseLogger, { service: 'CustomerPlanPaymentsService' });

  constructor(
    private readonly plans: CustomerPlansRepository = getCustomerPlansRepository(),
    private readonly bookings: BookingsRepository = getBookingsRepository(),
    private readonly vendors: VendorGateway = getVendorGateway(),
    private readonly packages: CatalogPackageGateway = getCatalogPackageGateway(),
    private readonly v2Factory: () => PlanCheckoutV2Service = () => getPlanCheckoutV2Service(this.plans),
    private readonly capacity: () => CapacityReservationGateway = getCapacityReservationGateway,
    private readonly renewals: () => Pick<PlanRenewalsService, 'pay'> = () => getPlanRenewalsService(this.plans),
    private readonly defaultCrews: () => Pick<DefaultCrewService, 'assign'> = () => new DefaultCrewService(this.plans),
  ) {}

  private get v2(): PlanCheckoutV2Service {
    return this.v2Factory();
  }

  async initiate(request: LambdaRequest): Promise<CustomerPlanPaymentResponse> {
    const customerId = requireCustomerId(request);
    const planId = pathId(request, 'planId');
    const idempotencyKey = headerValue(request, 'Idempotency-Key');
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new ValidationError('Idempotency-Key header is required');
    }

    const replay = await this.plans.getIdempotentPayment(customerId, planId, idempotencyKey);
    if (replay?.capacityEngine === CAPACITY_ENGINE.V2) return toResponse(await this.v2.advance(replay, 'customer'));
    if (replay) return toResponse(await this.reconcileExpiry(replay));

    const plan = await this.requireOwnedPlan(planId, customerId, 'Not authorized to pay for this plan');
    if (plan.capacityEngine === CAPACITY_ENGINE.V2 && plan.paymentStatus === 'PAID') {
      // Same endpoint, next cycle: a paid auto-renewing plan pays its due renewal here.
      return toResponse(await this.renewals().pay({ plan, idempotencyKey, provider: resolveProvider() }));
    }
    if (plan.paymentStatus === 'PAID' || plan.status === 'ACTIVE' || plan.status === 'AWAITING_FIRST_JOB') {
      throw new BusinessRuleError('Plan is already paid');
    }
    if (plan.status !== 'PENDING_PAYMENT') {
      throw new BusinessRuleError(`Plan ${planId} is not awaiting payment`);
    }
    // The car may have got a plan since this order was made.
    await assertCarHasNoPlan(this.plans, plan);
    if (plan.capacityEngine === CAPACITY_ENGINE.V2) {
      // The engine was fixed at plan creation; legacy Vendor holds never apply to V2 plans.
      return toResponse(await this.v2.initiate({ plan, customerId, idempotencyKey, provider: resolveProvider() }));
    }

    // A plan has one capacity pointer, keyed by planId. Reuse a live payment attempt
    // rather than creating another payment that could outlive or release the same hold.
    const inFlight = (await this.plans.listPayments(planId))
      .find((payment) => payment.status === 'PENDING');
    if (inFlight) {
      const reconciled = await this.reconcileExpiry(inFlight);
      if (reconciled.status === 'PENDING') return toResponse(reconciled);
    }

    const amountMinor = plan.pricingSnapshot.totalMinor;
    const currency = plan.pricingSnapshot.currency.toUpperCase();
    const providerAmountMinor = toProviderMinor(amountMinor, currency);
    const provider = resolveProvider();
    const now = new Date();
    const paymentId = EntityIdGenerator.PaymentId();
    const expiresAt = new Date(now.getTime() + PAYMENT_TTL_MS).toISOString();

    // Capacity is held before a provider checkout is created. This prevents a payment
    // from succeeding only to be rejected during activation because another checkout
    // consumed the final capacity in the meantime.
    await this.assertLegacyCapacityOpen(plan);
    await this.holdCapacity(plan, paymentId, expiresAt);

    let checkoutToken = `sandbox_${randomUUID()}`;
    let checkoutKeyId: string | undefined;
    let providerOrderId: string | undefined;
    let record: PlanPaymentRecord;
    try {
      if (provider === 'RAZORPAY') {
        const razorpay = getRazorpayGateway();
        const order = await razorpay.createOrder({
          amountPaise: providerAmountMinor,
          currency,
          receipt: paymentId,
          notes: { planId, paymentId, customerId },
        });
        assertProviderAmountMatches(amountMinor, currency, order.amount);
        checkoutToken = order.id;
        providerOrderId = order.id;
        checkoutKeyId = razorpay.publicKeyId();
      }

      record = {
        paymentId,
        planId,
        customerId,
        amountMinor,
        providerAmountMinor,
        currency,
        status: 'PENDING',
        provider,
        checkoutToken,
        ...(checkoutKeyId ? { checkoutKeyId } : {}),
        ...(providerOrderId ? { providerOrderId } : {}),
        idempotencyKey,
        expiresAt,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      await this.plans.createPayment(record);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) {
        const raced = await this.plans.getIdempotentPayment(customerId, planId, idempotencyKey);
        if (raced) return toResponse(raced);
      }
      await this.releaseCapacityAfterCheckoutFailure(planId);
      throw error;
    }
    this.logger.info({ event: 'plan_payment_initiated', planId, paymentId, provider });
    return toResponse(record);
  }

  async getPayment(request: LambdaRequest): Promise<CustomerPlanPaymentResponse> {
    const customerId = requireCustomerId(request);
    const planId = pathId(request, 'planId');
    const paymentId = pathId(request, 'paymentId');
    const payment = await this.requireOwnedPayment(planId, paymentId, customerId, 'Not authorized to view this payment');
    if (payment.capacityEngine === CAPACITY_ENGINE.V2) return toResponse(await this.v2.refresh(payment));
    return toResponse(await this.reconcileExpiry(payment));
  }

  /** Sandbox-only completion; the plan snapshot stays authoritative for the amount. */
  async sandboxComplete(request: LambdaRequest): Promise<CustomerPlanPaymentResponse> {
    if (!sandboxEnabled()) {
      throw new BookingError('SANDBOX_DISABLED', 'Sandbox payment completion is not enabled', 403);
    }
    const customerId = requireCustomerId(request);
    const planId = pathId(request, 'planId');
    const paymentId = pathId(request, 'paymentId');
    const outcome = typeof (request.body as { outcome?: unknown } | null)?.outcome === 'string'
      ? (request.body as { outcome: string }).outcome.trim().toUpperCase()
      : '';
    if (!['SUCCESS', 'FAILURE', 'CANCELLED'].includes(outcome)) {
      throw new ValidationError('outcome must be SUCCESS, FAILURE, or CANCELLED');
    }

    let payment = await this.requireOwnedPayment(planId, paymentId, customerId, 'Not authorized to complete this payment');
    if (payment.capacityEngine === CAPACITY_ENGINE.V2) {
      if (payment.provider !== 'SANDBOX') throw new BusinessRuleError('Payment is not a sandbox checkout');
      return toResponse(outcome === 'SUCCESS'
        ? await this.v2.recordCapture({ planId, paymentId, providerPaymentId: `sandbox_${paymentId}`, source: PAYMENT_CAPTURE_SOURCE.SANDBOX })
        : await this.v2.recordPaymentFailure({ planId, paymentId, cancelled: outcome === 'CANCELLED' }));
    }
    payment = await this.reconcileExpiry(payment);
    if (payment.status === 'PAID') return toResponse(payment);
    if (payment.status !== 'PENDING') {
      throw new BusinessRuleError(`Payment ${paymentId} is ${payment.status}`);
    }
    if (outcome === 'SUCCESS') return toResponse(await this.markPaid(payment));

    const now = new Date().toISOString();
    await this.vendors.releasePlanCapacity(payment.planId);
    return toResponse(await this.plans.savePayment({
      ...payment,
      status: outcome === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
      updatedAt: now,
      completedAt: now,
    }));
  }

  /** Razorpay checkout callback: the signature must verify; the plan snapshot amount stays authoritative. */
  async confirmProviderPayment(request: LambdaRequest): Promise<CustomerPlanPaymentResponse> {
    const customerId = requireCustomerId(request);
    const planId = pathId(request, 'planId');
    const paymentId = pathId(request, 'paymentId');
    const body = (request.body ?? {}) as Record<string, unknown>;
    const read = (...keys: string[]) => {
      for (const key of keys) {
        const value = body[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
      return '';
    };
    const orderId = read('razorpay_order_id', 'orderId');
    const providerPaymentId = read('razorpay_payment_id', 'paymentId');
    const signature = read('razorpay_signature', 'signature');
    if (!orderId || !providerPaymentId || !signature) {
      throw new ValidationError('orderId, paymentId, and signature are required');
    }

    let payment = await this.requireOwnedPayment(planId, paymentId, customerId, 'Not authorized to complete this payment');
    if (payment.capacityEngine === CAPACITY_ENGINE.V2) {
      if (payment.provider !== 'RAZORPAY') throw new BusinessRuleError('Payment is not a Razorpay checkout');
      if (payment.providerOrderId && payment.providerOrderId !== orderId) {
        throw new BusinessRuleError('Razorpay order does not match this payment');
      }
      if (!getRazorpayGateway().verifyPaymentSignature({ orderId, paymentId: providerPaymentId, signature })) {
        recordCheckoutMetric(CHECKOUT_METRIC.PAYMENT_SIGNATURE_INVALID);
        throw new BookingError('PAYMENT_SIGNATURE_INVALID', 'Razorpay payment signature verification failed', 400);
      }
      return toResponse(await this.v2.recordCapture({
        planId,
        paymentId,
        providerPaymentId,
        source: PAYMENT_CAPTURE_SOURCE.CLIENT_CONFIRM,
      }));
    }
    payment = await this.reconcileExpiry(payment);
    if (payment.status === 'PAID') return toResponse(payment);
    if (payment.status !== 'PENDING') throw new BusinessRuleError(`Payment ${paymentId} is ${payment.status}`);
    if (payment.provider !== 'RAZORPAY') throw new BusinessRuleError('Payment is not a Razorpay checkout');
    if (payment.providerOrderId && payment.providerOrderId !== orderId) {
      throw new BusinessRuleError('Razorpay order does not match this payment');
    }
    if (!getRazorpayGateway().verifyPaymentSignature({ orderId, paymentId: providerPaymentId, signature })) {
      throw new BookingError('PAYMENT_SIGNATURE_INVALID', 'Razorpay payment signature verification failed', 400);
    }
    return toResponse(await this.markPaid(payment, providerPaymentId));
  }

  /**
   * A captured Razorpay payment reported by the Payment Service. Works when the app closed before it
   * could confirm. Anything that cannot be applied throws, so the event is retried and then kept in
   * the dead-letter queue for a person: the customer's money is already taken.
   */
  async recordProviderCapture(input: { planId: string; paymentId: string; providerPaymentId: string }): Promise<void> {
    const { planId, paymentId, providerPaymentId } = input;
    const payment = await this.plans.getPayment(planId, paymentId);
    if (!payment) throw new NotFoundError(`Payment ${paymentId} not found`);
    if (payment.status === 'PAID' && payment.providerPaymentId === providerPaymentId) return;

    // Provider truth, never the event's own claims.
    const captured = await getRazorpayGateway().fetchPayment(providerPaymentId);
    if (captured.orderId !== payment.providerOrderId) {
      throw new BookingError('PAYMENT_ORDER_MISMATCH', 'Payment does not belong to this checkout order', 409, undefined, false);
    }
    if (captured.status !== 'captured') {
      throw new BookingError('PAYMENT_NOT_CAPTURED', 'Razorpay has not captured this payment', 409, undefined, true);
    }
    if (captured.amount !== payment.providerAmountMinor || captured.currency.toUpperCase() !== payment.currency.toUpperCase()) {
      throw new BookingError('PAYMENT_AMOUNT_MISMATCH', 'Captured amount does not match the checkout', 409, 'amount', false);
    }
    const paidBefore = (await this.plans.listPayments(planId)).some((other) => other.status === 'PAID');
    if (payment.status !== 'PENDING' || paidBefore) {
      this.logger.error({ event: 'plan_payment_needs_review', planId, paymentId, status: payment.status, paidBefore });
      throw new BookingError('PAYMENT_NEEDS_REVIEW', 'Money was captured for a payment that can no longer be applied', 409, undefined, false);
    }
    if ((await this.markPaid(payment, providerPaymentId)).status !== 'PAID') {
      throw new BookingError('PAYMENT_ACTIVATION_IN_PROGRESS', 'Another request is activating this plan', 409, undefined, true);
    }
  }

  /**
   * A refused try reported by the Payment Service. The payment stays open, because the customer can
   * try again on the same order; they are told once per payment in case they already left the app.
   */
  async recordProviderFailure(input: { planId: string; paymentId: string }): Promise<void> {
    const payment = await this.plans.getPayment(input.planId, input.paymentId);
    if (payment?.status !== 'PENDING') return;
    for (const item of paymentFailedOutbox(payment, new Date().toISOString())) {
      await this.plans.announcePaymentFailure(payment, item);
    }
  }

  /** Returns the payment still pending when another caller is activating the plan right now. */
  private async markPaid(payment: PlanPaymentRecord, providerPaymentId?: string): Promise<PlanPaymentRecord> {
    const { planId, paymentId } = payment;
    if (!(await this.plans.claimPaymentActivation(planId, paymentId, Date.now(), ACTIVATION_LEASE_MS))) {
      return (await this.plans.getPayment(planId, paymentId)) ?? payment;
    }
    try {
      return await this.activateAndSave(payment, providerPaymentId);
    } catch (error) {
      await this.plans.releasePaymentActivation(planId, paymentId).catch(() => undefined);
      throw error;
    }
  }

  private async activateAndSave(payment: PlanPaymentRecord, providerPaymentId?: string): Promise<PlanPaymentRecord> {
    const plan = await this.plans.getPlan(payment.planId);
    if (!plan) throw new NotFoundError(`Plan with ID ${payment.planId} not found`);
    if (payment.amountMinor !== plan.pricingSnapshot.totalMinor
      || payment.currency.toUpperCase() !== plan.pricingSnapshot.currency.toUpperCase()) {
      throw new BookingError('PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match the plan', 409, 'amount');
    }
    await this.activate(plan, payment);
    const now = new Date().toISOString();
    return this.plans.savePayment({
      ...payment,
      status: 'PAID',
      updatedAt: now,
      completedAt: now,
      ...(providerPaymentId ? { providerPaymentId } : {}),
    });
  }

  private async activate(plan: CustomerPlanRecord, payment: PlanPaymentRecord): Promise<void> {
    const now = new Date().toISOString();
    const alreadyPaid = (plan.status === 'ACTIVE' || plan.status === 'AWAITING_FIRST_JOB')
      && plan.paymentStatus === 'PAID'
      && Boolean(plan.firstJobId);

    // Legacy PENDING_PAYMENT plans may predate preferredDays on the catalog window.
    // Re-read the published package once so activation can proceed after ops republishes.
    const activatedPlan = await this.ensurePreferredDays(plan);

    /** Converts the payment-time hold to sold capacity. Legacy pending payments reacquire. */
    let soldCommitmentId: string | undefined;
    if (!alreadyPaid) {
      const sold = await this.vendors.confirmPlanCapacity({
        ...this.capacityMatch(activatedPlan),
        demandQuantity: planVisitSlotDemand(activatedPlan),
        planId: activatedPlan.planId,
        paymentId: payment.paymentId,
      });
      soldCommitmentId = sold?.commitmentId;
    }

    // Always ensure visit entitlement rows exist (idempotent).
    const planned = materializePackageVisits({ plan: activatedPlan, now });
    // Also on a retry: an interrupted first attempt may have stored no visits yet. Stored ones are kept as they are.
    const visits = await this.plans.createVisitsIfAbsent(await this.defaultCrews().assign({
      vendorId: activatedPlan.vendorId,
      offeringId: activatedPlan.offeringId || activatedPlan.packageId,
      visits: planned,
      ...(soldCommitmentId ? { soldCommitmentId } : {}),
      now,
    }));
    const progress = computeVisitProgress(visits);
    const firstVisitId = visits[0]?.visitId;
    const firstJobId = activatedPlan.firstJobId ?? firstVisitId ?? EntityIdGenerator.BookingId();

    if (!activatedPlan.firstJobId) {
      try {
        await this.bookings.createPackageLinkedBooking(buildFirstJobBooking(activatedPlan, firstJobId, now));
      } catch (error) {
        // An interrupted earlier activation already wrote this job; carry on from there.
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    if (alreadyPaid) {
      // Payment replay: visits may have been missing on older activations.
      if (!activatedPlan.visitProgress || activatedPlan.remainingVisits !== progress.remainingVisits) {
        await this.plans.savePlan(
          {
            ...activatedPlan,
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
              blockedVisits: progress.blockedVisits,
            },
            ...(activatedPlan.validityDays && !activatedPlan.validUntil
              ? { validUntil: validityEndsAt(activatedPlan.activatedAt ?? now, activatedPlan.validityDays) }
              : {}),
            updatedAt: now,
            version: activatedPlan.version + 1,
          },
          activatedPlan.version,
        ).catch(() => undefined);
      }
      return;
    }

    await this.plans.savePlan(
      {
        ...activatedPlan,
        status: 'AWAITING_FIRST_JOB',
        paymentStatus: 'PAID',
        firstJobId,
        activatedAt: now,
        ...(activatedPlan.validityDays
          ? { validUntil: validityEndsAt(now, activatedPlan.validityDays) }
          : {}),
        scheduleState: progress.scheduleState,
        remainingVisits: progress.remainingVisits,
        visitProgress: {
          totalVisits: progress.totalVisits,
          remainingVisits: progress.remainingVisits,
          completedVisits: progress.completedVisits,
          cancelledVisits: progress.cancelledVisits,
          missedVisits: progress.missedVisits,
          scheduledVisits: progress.scheduledVisits,
          unscheduledVisits: progress.unscheduledVisits,
          inProgressVisits: progress.inProgressVisits,
          blockedVisits: progress.blockedVisits,
        },
        updatedAt: now,
        version: activatedPlan.version + 1,
        autoRenew: activatedPlan.autoRenew === true,
      },
      activatedPlan.version,
      ...legacyActivationOutbox(activatedPlan, payment.paymentId, visits, now),
    );
    this.logger.info({
      event: 'customer_plan_awaiting_first_job',
      planId: activatedPlan.planId,
      firstJobId,
      visitCount: visits.length,
      autoRenew: activatedPlan.autoRenew === true,
    });
  }

  /**
   * Plans snapshot visitWindow at checkout. Older snapshots may lack preferredDays
   * even after catalog republish — refresh once from the published package.
   */
  private async ensurePreferredDays(plan: CustomerPlanRecord): Promise<CustomerPlanRecord> {
    if (plan.visitWindow.preferredDays?.length) return plan;
    const communityId = plan.location.communityId?.trim();
    if (!communityId) {
      throw new BookingError(
        'SERVICE_DAYS_REQUIRED',
        'Plan visit window is missing preferredDays; cannot materialize dated visits',
        409,
        'visitWindow.preferredDays',
        false,
      );
    }
    const catalogPackage = await this.packages.getPackage({
      packageId: plan.offeringId,
      communityId,
    });
    const visitWindow = resolveVisitWindow(catalogPackage, plan.visitWindowId);
    this.logger.info({
      event: 'customer_plan_preferred_days_backfilled',
      planId: plan.planId,
      visitWindowId: plan.visitWindowId,
      preferredDays: visitWindow.preferredDays,
    });
    return { ...plan, visitWindow };
  }

  private async reconcileExpiry(payment: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    if (payment.status !== 'PENDING' || Date.parse(payment.expiresAt) > Date.now()) return payment;
    // Release before persisting EXPIRED. If the vendor dependency is temporarily unavailable,
    // leaving this payment PENDING lets the next retry complete the release instead of leaking a hold.
    await this.vendors.releasePlanCapacity(payment.planId);
    const now = new Date().toISOString();
    return this.plans.savePayment({ ...payment, status: 'EXPIRED', updatedAt: now, completedAt: now });
  }

  /**
   * A legacy plan created before its community or vendor joined an activation
   * scope must not take legacy Vendor capacity once that scope stops selling legacy.
   */
  private async assertLegacyCapacityOpen(plan: CustomerPlanRecord): Promise<void> {
    if (engineForNewPlans() !== CAPACITY_ENGINE_SETTING.SCOPED) return;
    const route = await this.capacity().resolveEngine({ communityId: this.capacityCommunityId(plan), vendorId: plan.vendorId });
    if (route.engine === CAPACITY_ENGINE.LEGACY) return;
    const closed = route.engine === 'closed';
    throw new BookingError(
      'CAPACITY_SALES_CLOSED',
      closed
        ? 'New subscriptions are temporarily paused in this community'
        : 'This plan was created before subscription capacity opened here; create a new plan to continue',
      409,
      undefined,
      closed,
    );
  }

  private async holdCapacity(plan: CustomerPlanRecord, paymentId: string, expiresAt: string): Promise<void> {
    await this.vendors.holdPlanCapacity({
      ...this.capacityMatch(plan),
      demandQuantity: planVisitSlotDemand(plan),
      planId: plan.planId,
      paymentId,
      expiresAt,
    });
  }

  /** Vendor/community/offering plus optional visit-window match for period eligibility. */
  private capacityMatch(plan: CustomerPlanRecord): {
    vendorId: string;
    communityId: string;
    offeringId: string;
    dailyWindow?: { startTime: string; endTime: string };
    preferredDays?: Array<
      'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY'
    >;
  } {
    const startTime = plan.visitWindow.startTime?.trim();
    const endTime = plan.visitWindow.endTime?.trim();
    const preferredDays = mapPreferredDays(plan.visitWindow.preferredDays);
    return {
      vendorId: plan.vendorId,
      communityId: this.capacityCommunityId(plan),
      offeringId: plan.offeringId || plan.packageId,
      ...(startTime && endTime ? { dailyWindow: { startTime, endTime } } : {}),
      ...(preferredDays ? { preferredDays } : {}),
    };
  }

  private capacityCommunityId(plan: CustomerPlanRecord): string {
    const communityId = plan.location.communityId;
    if (!communityId) {
      throw new BookingError(
        'CAPACITY_UNAVAILABLE',
        'Plan community is required to reserve vendor capacity',
        409,
        'location.communityId',
        false,
      );
    }
    return communityId;
  }

  private async releaseCapacityAfterCheckoutFailure(planId: string): Promise<void> {
    try {
      await this.vendors.releasePlanCapacity(planId);
    } catch (releaseError) {
      this.logger.error({ event: 'plan_capacity_hold_release_failed', planId, error: releaseError });
    }
  }

  private async requireOwnedPlan(planId: string, customerId: string, forbidden: string): Promise<CustomerPlanRecord> {
    const plan = await this.plans.getPlan(planId);
    if (!plan) throw new NotFoundError(`Plan with ID ${planId} not found`);
    if (plan.customerId !== customerId) throw new ForbiddenError(forbidden);
    return plan;
  }

  private async requireOwnedPayment(
    planId: string,
    paymentId: string,
    customerId: string,
    forbidden: string,
  ): Promise<PlanPaymentRecord> {
    const payment = await this.plans.getPayment(planId, paymentId);
    if (!payment) throw new NotFoundError(`Payment ${paymentId} not found`);
    if (payment.customerId !== customerId) throw new ForbiddenError(forbidden);
    return payment;
  }
}

function toResponse(record: PlanPaymentRecord): CustomerPlanPaymentResponse {
  const {
    customerId: _customerId,
    idempotencyKey: _key,
    providerPaymentId: _providerPaymentId,
    version: _version,
    manifestId: _manifestId,
    manifestChecksum: _checksum,
    reservationId: _reservationId,
    checkoutDueAt: _due,
    paymentOrderRequestedAt: _orderRequested,
    captureSource: _source,
    lastErrorCode: _lastError,
    recoveryAttempts: _recoveryAttempts,
    capacityEngine: _engine,
    ...rest
  } = record;
  return {
    ...rest,
    providerAmountMinor: record.providerAmountMinor,
    sandboxEnabled: sandboxEnabled(),
  };
}

const VISIT_DAY_TO_DOW = {
  MON: 'MONDAY',
  TUE: 'TUESDAY',
  WED: 'WEDNESDAY',
  THU: 'THURSDAY',
  FRI: 'FRIDAY',
  SAT: 'SATURDAY',
  SUN: 'SUNDAY',
} as const;

function mapPreferredDays(
  days: CustomerPlanRecord['visitWindow']['preferredDays'],
): Array<'MONDAY' | 'TUESDAY' | 'WEDNESDAY' | 'THURSDAY' | 'FRIDAY' | 'SATURDAY' | 'SUNDAY'> | undefined {
  if (!days?.length) return undefined;
  // Dropping an unknown day would silently widen or change what the customer bought.
  return [...new Set(days.map((day) => {
    const known = normalizeVisitDay(day);
    if (!known) {
      throw new BookingError('SERVICE_DAYS_INVALID', `Invalid preferred day ${day}`, 409, 'visitWindow.preferredDays', false);
    }
    return VISIT_DAY_TO_DOW[known];
  }))];
}

let service: CustomerPlanPaymentsService;

export function getCustomerPlanPaymentsService() {
  if (!service) service = new CustomerPlanPaymentsService();
  return service;
}
