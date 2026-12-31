import { randomUUID } from 'crypto';

import {
  CAPACITY_CONTRACT_ERROR,
  CAPACITY_PAYMENT_ASSOCIATION,
  CAPACITY_PAYMENT_DISPOSITION,
  CAPACITY_RELEASE_REASON,
  CAPACITY_RENEWAL_RELEASE_REASON,
  CAPACITY_RESERVATION_STATUS,
  customerPlanActivatedIdempotencyKey,
  type CapacityManifestWithLines,
  type CapacityPaymentDisposition,
  type CapacityReleaseReason,
  type CapacityRenewalExtension,
  type CapacityRenewalReleaseReason,
  type CapacityReservation,
  type PlanPaymentDispositionResult,
} from '@api-hub/event-platform';
import { BusinessRuleError, ConditionalWriteConflictError, EntityIdGenerator, NotFoundError } from '@api-hub/utils';
import { createChildLogger, createLogger } from '@api-hub/observability';

import {
  CAPACITY_ENGINE,
  capacityV2Config,
  LATE_PAYMENT_RECOVERY_POLICY,
  type CapacityV2Config,
} from '../configs/capacity-v2.config';
import { assertProviderAmountMatches, toProviderMinor } from '../domain/money';
import { chosenServiceDays } from '../domain/customer-plan';
import { visitsFromManifest } from '../domain/manifest-visits';
import { computeVisitProgress, validityEndsAt, withoutCrewAssignment } from '../domain/package-visit';
import { buildFirstJobBooking } from '../domain/package-first-job';
import { paymentFailedOutbox, renewedOutbox } from '../domain/plan-billing-events';
import { buildRenewal, lastPaidCycle, planTimezone, startOfDayIso } from '../domain/plan-renewal';
import { isRolling, progressFields, rollingForNewPlan, termsFromManifest, visitsByCycle, withVisitCounts } from '../domain/visit-generation';
import { planningStartDate } from '../domain/visit-recurrence';
import { BookingError } from '../errors';
import {
  CapacityOutcomeUnknownError,
  CapacityReservationRejectedError,
  getCapacityReservationGateway,
  type CapacityReservationGateway,
} from '../integrations/capacity-reservation.client';
import {
  getRazorpayGateway,
  isDefinitiveProviderRejection,
  type RazorpayGateway,
  type RazorpayPayment,
} from '../integrations/razorpay.client';
import { BookingsRepository, getBookingsRepository } from '../repositories/bookings.repository';
import { getPlanCheckoutRepository, PlanCheckoutRepository } from '../repositories/plan-checkout.repository';
import type { CustomerPlanRecord, PlanPaymentRecord, VisitDay } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { PACKAGE_VISIT_STATUS } from '../types/package-visit.types';
import type { PaymentProvider } from '../types/payment.types';
import { RENEWAL_STATUS, type PlanRenewalRecord } from '../types/plan-renewal.types';
import {
  CAPTURED_CHECKOUT_STATES,
  CHECKOUT_STATE,
  MATERIALIZATION_STATUS,
  PAYMENT_CAPTURE_SOURCE,
  PAYMENT_EXCEPTION_KIND,
  PAYMENT_EXCEPTION_STATUS,
  VISIT_ENTITLEMENT_STATUS,
  type CheckoutState,
  type PaymentCaptureSource,
  type PaymentExceptionKind,
  type PaymentExceptionRecord,
  type VisitMaterializationJobRecord,
} from '../types/plan-checkout.types';
import { CHECKOUT_METRIC, recordCheckoutMetric } from './checkout-metrics';
import { getVisitGenerationService, type VisitGenerationService } from './visit-generation.service';

const baseLogger = createLogger({ service: 'plan-checkout-v2-service', redactPII: true });

/** Recovery stops retrying and asks for a human after this many attempts. */
const MAX_RECOVERY_ATTEMPTS = 12;
/** Pre-payment states are reclaimed only after any in-flight request has certainly finished. */
const ABANDONED_AFTER_MS = 2 * 60 * 1000;
const RETRY_SOON_MS = 30 * 1000;
const TRANSITION_RETRIES = 4;
const RENEWAL_PAYMENT_WINDOW_MS = 30 * 60 * 1000;

/** Ask the customer to retry with the same Idempotency-Key; recovery continues meanwhile. */
export class CheckoutPendingError extends BookingError {
  constructor(readonly attempt: PlanPaymentRecord) {
    super('CHECKOUT_PENDING_RECOVERY', 'Checkout is still being prepared; retry with the same Idempotency-Key', 503, undefined, true);
    this.name = 'CheckoutPendingError';
  }
}

type AdvanceMode = 'customer' | 'recovery';

export interface PlanCheckoutDependencies {
  plans: {
    getPlan(planId: string, options?: { consistent?: boolean }): Promise<CustomerPlanRecord | null>;
    getIdempotentPayment(customerId: string, planId: string, key: string): Promise<PlanPaymentRecord | null>;
    listVisits(planId: string): Promise<PackageVisitRecord[]>;
    listPayments(planId: string): Promise<PlanPaymentRecord[]>;
  };
  checkout: PlanCheckoutRepository;
  capacity: CapacityReservationGateway;
  generation: VisitGenerationService;
  razorpay: () => RazorpayGateway;
  bookings: Pick<BookingsRepository, 'createPackageLinkedBooking'>;
  config: () => CapacityV2Config;
  clock: () => Date;
}

/**
 * V2 plan checkout. Booking owns the attempt, payment and visits; Availability
 * owns capacity. Every step is idempotent on the attempt id and persisted before
 * the next external call, so customer replays and the recovery worker converge.
 */
export class PlanCheckoutV2Service {
  private readonly logger = createChildLogger(baseLogger, { service: 'PlanCheckoutV2Service' });

  constructor(private readonly deps: PlanCheckoutDependencies) {}

  // --- Checkout ----------------------------------------------------------

  async initiate(input: {
    plan: CustomerPlanRecord;
    customerId: string;
    idempotencyKey: string;
    provider: PaymentProvider;
  }): Promise<PlanPaymentRecord> {
    const { plan, customerId, idempotencyKey, provider } = input;
    const replay = await this.deps.plans.getIdempotentPayment(customerId, plan.planId, idempotencyKey);
    if (replay) return this.advance(replay, 'customer');

    let supersedes: string | undefined;
    if (plan.activeCheckoutAttemptId) {
      const active = await this.deps.checkout.getAttempt(plan.planId, plan.activeCheckoutAttemptId);
      if (active && !isTerminal(active)) {
        // One live attempt per plan: a second key returns the attempt already holding capacity.
        return this.advance(active, 'customer');
      }
      supersedes = plan.activeCheckoutAttemptId;
    }

    const now = this.now();
    const amountMinor = plan.pricingSnapshot.totalMinor;
    const currency = plan.pricingSnapshot.currency.toUpperCase();
    const attempt: PlanPaymentRecord = {
      paymentId: EntityIdGenerator.PaymentId(),
      planId: plan.planId,
      customerId,
      amountMinor,
      providerAmountMinor: toProviderMinor(amountMinor, currency),
      currency,
      status: 'PENDING',
      provider,
      checkoutToken: '',
      idempotencyKey,
      expiresAt: new Date(now.getTime() + ABANDONED_AFTER_MS).toISOString(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      capacityEngine: CAPACITY_ENGINE.V2,
      checkoutState: CHECKOUT_STATE.CREATED,
      version: 1,
      checkoutDueAt: new Date(now.getTime() + ABANDONED_AFTER_MS).toISOString(),
      recoveryAttempts: 0,
    };
    try {
      await this.deps.checkout.createAttempt({ plan, attempt, ...(supersedes ? { supersedes } : {}) });
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      const raced = await this.deps.plans.getIdempotentPayment(customerId, plan.planId, idempotencyKey);
      if (raced) return this.advance(raced, 'customer');
      const fresh = await this.deps.plans.getPlan(plan.planId);
      const active = fresh?.activeCheckoutAttemptId
        ? await this.deps.checkout.getAttempt(plan.planId, fresh.activeCheckoutAttemptId)
        : null;
      if (active && !isTerminal(active)) return this.advance(active, 'customer');
      throw new BookingError('CHECKOUT_CONFLICT', 'Plan changed during checkout; retry', 409, undefined, true);
    }
    recordCheckoutMetric(CHECKOUT_METRIC.ATTEMPT_CREATED);
    this.logger.info({ event: 'plan_checkout_attempt_created', planId: plan.planId, paymentId: attempt.paymentId, provider });
    return this.advance(attempt, 'customer');
  }

  /**
   * Opens a payment for a renewal whose capacity the plan already reserves, so
   * it starts where a first checkout is after its hold. The renewal row allows
   * one live attempt at a time.
   */
  async initiateRenewal(input: {
    renewal: PlanRenewalRecord;
    idempotencyKey: string;
    provider: PaymentProvider;
  }): Promise<PlanPaymentRecord> {
    const { renewal, idempotencyKey, provider } = input;
    if (renewal.activeAttemptId) {
      const active = await this.deps.checkout.getAttempt(renewal.planId, renewal.activeAttemptId);
      if (active && !isTerminal(active)) return this.advance(active, 'customer');
    }
    const now = this.now();
    // Short window: the provider is asked for the truth soon after it, and the customer may simply try again until payBy.
    const paymentEndsAt = new Date(Math.min(now.getTime() + RENEWAL_PAYMENT_WINDOW_MS, Date.parse(renewal.payBy))).toISOString();
    const attempt: PlanPaymentRecord = {
      paymentId: EntityIdGenerator.PaymentId(),
      planId: renewal.planId,
      customerId: renewal.customerId,
      amountMinor: renewal.amountMinor,
      providerAmountMinor: toProviderMinor(renewal.amountMinor, renewal.currency),
      currency: renewal.currency,
      status: 'PENDING',
      provider,
      checkoutToken: '',
      idempotencyKey,
      billingCycle: renewal.billingCycle,
      expiresAt: paymentEndsAt,
      holdExpiresAt: paymentEndsAt,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      capacityEngine: CAPACITY_ENGINE.V2,
      checkoutState: CHECKOUT_STATE.CAPACITY_HELD,
      version: 1,
      checkoutDueAt: new Date(now.getTime() + ABANDONED_AFTER_MS).toISOString(),
      recoveryAttempts: 0,
    };
    await this.deps.checkout.createRenewalAttempt(attempt, {
      ...renewal,
      status: RENEWAL_STATUS.DUE,
      nextActionAt: renewal.payBy,
      activeAttemptId: attempt.paymentId,
      version: renewal.version + 1,
      updatedAt: now.toISOString(),
    }, renewal.version);
    recordCheckoutMetric(CHECKOUT_METRIC.ATTEMPT_CREATED);
    this.logger.info({ event: 'plan_renewal_attempt_created', planId: attempt.planId, paymentId: attempt.paymentId, billingCycle: renewal.billingCycle, provider });
    return this.advance(attempt, 'customer');
  }

  /** Customer read: resolves expiry and any capture the provider already has. */
  async refresh(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    if (attempt.checkoutState === CHECKOUT_STATE.PAYMENT_PENDING && this.holdExpired(attempt)) {
      return this.resolvePendingPayment(attempt, 'customer');
    }
    return attempt;
  }

  /**
   * Drives the attempt as far as it can go without the customer paying.
   * Customer mode surfaces uncertainty as a retryable error; recovery mode
   * also reclaims abandoned attempts.
   */
  async advance(start: PlanPaymentRecord, mode: AdvanceMode): Promise<PlanPaymentRecord> {
    let attempt = start;
    for (let step = 0; step < 12; step += 1) {
      const state = attempt.checkoutState;
      let next: PlanPaymentRecord;
      try {
        switch (state) {
          case CHECKOUT_STATE.CREATED:
          case CHECKOUT_STATE.ALLOCATION_PREPARING:
            if (mode === 'recovery' && this.abandoned(attempt)) return this.abandon(attempt, CAPACITY_RELEASE_REASON.CHECKOUT_ABANDONED);
            next = await this.prepare(attempt);
            break;
          case CHECKOUT_STATE.CAPACITY_HOLDING:
            if (mode === 'recovery' && this.abandoned(attempt)) return this.abandon(attempt, CAPACITY_RELEASE_REASON.CHECKOUT_ABANDONED);
            next = await this.hold(attempt);
            break;
          case CHECKOUT_STATE.CAPACITY_HELD:
            if (mode === 'recovery') return this.abandon(attempt, CAPACITY_RELEASE_REASON.CHECKOUT_ABANDONED);
            next = await this.openPayment(attempt);
            break;
          case CHECKOUT_STATE.PAYMENT_ORDER_CREATING:
            next = await this.recoverOrder(attempt, mode);
            break;
          case CHECKOUT_STATE.PAYMENT_PENDING:
            if (mode === 'recovery') return this.resolvePendingPayment(attempt, mode);
            return attempt;
          case CHECKOUT_STATE.PAYMENT_CAPTURED:
          case CHECKOUT_STATE.CAPACITY_CONFIRMING:
            next = attempt.billingCycle ? await this.fulfilRenewal(attempt, attempt.billingCycle) : await this.confirmCapacity(attempt);
            break;
          case CHECKOUT_STATE.VISITS_MATERIALIZING:
            next = await this.materializeAndActivate(attempt);
            break;
          case CHECKOUT_STATE.COMPENSATING:
            next = await this.finishCompensation(attempt);
            break;
          default:
            return attempt;
        }
      } catch (error) {
        if (error instanceof AttemptRacedError) {
          attempt = await this.reload(attempt);
          continue;
        }
        if (isUncertain(error)) return this.deferUncertain(attempt, error, mode);
        throw error;
      }
      if (next === attempt || next.checkoutState === state) return next;
      attempt = next;
    }
    // Step budget spent without settling (persistent races): never hand a mid-flight attempt to the customer.
    this.logger.warn({ event: 'plan_checkout_step_budget_exhausted', planId: attempt.planId, paymentId: attempt.paymentId, state: attempt.checkoutState });
    return this.deferUncertain(attempt, new BookingError('CHECKOUT_PENDING_RECOVERY', 'Checkout did not settle', 503, undefined, true), mode);
  }

  private async prepare(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    const plan = await this.requirePlan(attempt.planId);
    const preparing = attempt.checkoutState === CHECKOUT_STATE.CREATED
      ? await this.transition(attempt, { checkoutState: CHECKOUT_STATE.ALLOCATION_PREPARING })
      : attempt;
    const communityId = plan.location.communityId?.trim();
    if (!communityId) {
      return this.fail(preparing, 'CAPACITY_UNAVAILABLE', new BookingError(
        'CAPACITY_UNAVAILABLE', 'Plan community is required to reserve capacity', 409, 'location.communityId', false,
      ));
    }
    try {
      const manifest = await this.deps.capacity.prepare({
        planId: plan.planId,
        customerId: plan.customerId,
        communityId,
        offeringId: plan.offeringId || plan.packageId,
        ...(plan.pricingSnapshot.packageVersion ? { offeringRevision: plan.pricingSnapshot.packageVersion } : {}),
        vehicleType: plan.vehicleType,
        visitWindowId: plan.visitWindowId,
        planningStartDate: planningStartDate(plan, this.now().toISOString()),
        autoRenew: plan.autoRenew === true,
        ...(chosenServiceDays(plan) ? { preferredDays: chosenServiceDays(plan) } : {}),
        idempotencyKey: `prepare:${attempt.paymentId}`,
        correlationId: attempt.paymentId,
      });
      if (plan.quotedSchedule && !(await this.matchesQuote(plan.quotedSchedule, manifest.manifestId))) {
        recordCheckoutMetric(CHECKOUT_METRIC.CAPACITY_REJECTED);
        return this.fail(preparing, 'QUOTE_SCHEDULE_CHANGED', new BookingError(
          'QUOTE_SCHEDULE_CHANGED', 'The quoted dates are no longer available; request a new quote', 409, 'quoteId', false,
        ));
      }
      return this.transition(preparing, {
        checkoutState: CHECKOUT_STATE.CAPACITY_HOLDING,
        manifestId: manifest.manifestId,
        manifestChecksum: manifest.checksum,
      });
    } catch (error) {
      if (isDefinitiveRejection(error)) {
        recordCheckoutMetric(CHECKOUT_METRIC.CAPACITY_REJECTED);
        return this.fail(preparing, (error as CapacityReservationRejectedError).rejection.code, error as BookingError);
      }
      throw error;
    }
  }

  /** Nothing is held or charged unless the paid cycle still falls on the dates the customer accepted. */
  private async matchesQuote(quoted: NonNullable<CustomerPlanRecord['quotedSchedule']>, manifestId: string): Promise<boolean> {
    const { lines } = await this.deps.capacity.getManifest(manifestId);
    const key = (entry: { serviceId: string; serviceDate: string }) => `${entry.serviceDate}|${entry.serviceId}`;
    const planned = lines.filter((line) => line.billingCycle === 1).map(key).sort();
    const accepted = quoted.map(key).sort();
    return planned.length === accepted.length && planned.every((entry, index) => entry === accepted[index]);
  }

  private async hold(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    let reservation: CapacityReservation;
    try {
      reservation = await this.deps.capacity.hold({
        manifestId: requireField(attempt.manifestId, 'manifestId'),
        manifestChecksum: requireField(attempt.manifestChecksum, 'manifestChecksum'),
        planId: attempt.planId,
        customerId: attempt.customerId,
        paymentAttemptId: attempt.paymentId,
        paymentAssociation: CAPACITY_PAYMENT_ASSOCIATION.CHECKOUT,
        idempotencyKey: `hold:${attempt.paymentId}`,
        correlationId: attempt.paymentId,
      });
    } catch (error) {
      if (error instanceof CapacityReservationRejectedError
        && error.rejection.code === CAPACITY_CONTRACT_ERROR.PAYMENT_ATTEMPT_ALREADY_RESERVED) {
        const existing = await this.deps.capacity.findByPaymentAttempt(attempt.paymentId);
        if (!existing) throw new CapacityOutcomeUnknownError('hold');
        reservation = existing;
      } else if (isDefinitiveRejection(error)) {
        recordCheckoutMetric(CHECKOUT_METRIC.CAPACITY_REJECTED);
        return this.fail(attempt, (error as CapacityReservationRejectedError).rejection.code, error as BookingError);
      } else {
        throw error;
      }
    }
    if (reservation.status !== CAPACITY_RESERVATION_STATUS.HELD || !reservation.holdExpiresAt) {
      // Holding/compensating are Availability's own recovery states: look again later.
      if (reservation.status === CAPACITY_RESERVATION_STATUS.HOLDING) throw new CapacityOutcomeUnknownError('hold');
      return this.fail(attempt, reservation.failureCode ?? 'CAPACITY_UNAVAILABLE', new BookingError(
        'CAPACITY_UNAVAILABLE', 'Capacity could not be held for this plan', 409, undefined, false,
      ));
    }
    recordCheckoutMetric(CHECKOUT_METRIC.CAPACITY_HELD);
    return this.transition(attempt, {
      checkoutState: CHECKOUT_STATE.CAPACITY_HELD,
      reservationId: reservation.reservationId,
      holdExpiresAt: reservation.holdExpiresAt,
      expiresAt: reservation.holdExpiresAt,
    });
  }

  /** Hands a sufficiently long hold to the payment provider. */
  private async openPayment(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    const config = this.deps.config();
    const remainingMs = Date.parse(requireField(attempt.holdExpiresAt, 'holdExpiresAt')) - this.now().getTime();
    if (remainingMs < config.minHoldRemainingSeconds * 1000) {
      recordCheckoutMetric(CHECKOUT_METRIC.HOLD_TOO_SHORT);
      const expired = await this.abandon(attempt, CAPACITY_RELEASE_REASON.CHECKOUT_ABANDONED);
      throw Object.assign(
        new BookingError('CHECKOUT_HOLD_EXPIRED', 'Capacity hold is too close to expiry; start a new checkout', 409, undefined, false),
        { attempt: expired },
      );
    }
    if (attempt.provider !== 'RAZORPAY') {
      return this.transition(attempt, {
        checkoutState: CHECKOUT_STATE.PAYMENT_PENDING,
        checkoutToken: `sandbox_${randomUUID()}`,
      });
    }
    const creating = await this.transition(attempt, {
      checkoutState: CHECKOUT_STATE.PAYMENT_ORDER_CREATING,
      paymentOrderRequestedAt: this.now().toISOString(),
    });
    return this.createOrder(creating);
  }

  private async createOrder(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    const razorpay = this.deps.razorpay();
    try {
      const order = await razorpay.createOrder({
        amountPaise: attempt.providerAmountMinor,
        currency: attempt.currency,
        receipt: attempt.paymentId,
        notes: { planId: attempt.planId, paymentId: attempt.paymentId, capacityEngine: CAPACITY_ENGINE.V2 },
      });
      assertProviderAmountMatches(attempt.amountMinor, attempt.currency, order.amount);
      recordCheckoutMetric(CHECKOUT_METRIC.ORDER_CREATED);
      return this.adoptOrder(attempt, order.id, razorpay.publicKeyId());
    } catch (error) {
      if (isDefinitiveProviderRejection(error)) {
        recordCheckoutMetric(CHECKOUT_METRIC.ORDER_REJECTED);
        await this.releaseHold(attempt, CAPACITY_RELEASE_REASON.PAYMENT_ORDER_FAILED);
        return this.fail(attempt, 'PAYMENT_PROVIDER_REJECTED', error as BookingError, { released: true });
      }
      recordCheckoutMetric(CHECKOUT_METRIC.ORDER_OUTCOME_UNKNOWN);
      throw new PaymentOrderUnknownError();
    }
  }

  private adoptOrder(attempt: PlanPaymentRecord, orderId: string, keyId: string): Promise<PlanPaymentRecord> {
    return this.transition(
      attempt,
      {
        checkoutState: CHECKOUT_STATE.PAYMENT_PENDING,
        providerOrderId: orderId,
        checkoutToken: orderId,
        checkoutKeyId: keyId,
      },
      [this.deps.checkout.orderPointerPut('RAZORPAY', orderId, attempt.planId, attempt.paymentId)],
    );
  }

  /**
   * The order request's outcome was lost. Razorpay orders are not idempotent, so
   * look the order up by receipt (= attempt id) before ever creating another.
   */
  private async recoverOrder(attempt: PlanPaymentRecord, mode: AdvanceMode): Promise<PlanPaymentRecord> {
    const razorpay = this.deps.razorpay();
    let orders;
    try {
      orders = (await razorpay.findOrdersByReceipt(attempt.paymentId))
        .filter((order) => order.receipt === attempt.paymentId && order.amount === attempt.providerAmountMinor);
    } catch {
      throw new PaymentOrderUnknownError();
    }
    if (orders.length > 0) {
      recordCheckoutMetric(CHECKOUT_METRIC.ORDER_RECOVERED);
      if (orders.length > 1) {
        this.logger.warn({ event: 'plan_checkout_multiple_orders_for_receipt', planId: attempt.planId, paymentId: attempt.paymentId, count: orders.length });
      }
      return this.adoptOrder(attempt, orders[0].id, razorpay.publicKeyId());
    }
    const holdLeftMs = Date.parse(attempt.holdExpiresAt ?? '') - this.now().getTime();
    if (mode === 'customer' && holdLeftMs >= this.deps.config().minHoldRemainingSeconds * 1000) {
      return this.createOrder(attempt);
    }
    return this.abandon(attempt, CAPACITY_RELEASE_REASON.CHECKOUT_ABANDONED);
  }

  /** Pending payment after the hold window: capture wins, otherwise release after the grace period. */
  private async resolvePendingPayment(attempt: PlanPaymentRecord, mode: AdvanceMode): Promise<PlanPaymentRecord> {
    // One refused payment is not final while the order is open: the customer can try again on it.
    let refused = false;
    if (attempt.provider === 'RAZORPAY' && attempt.providerOrderId) {
      let payments: RazorpayPayment[];
      try {
        payments = await this.deps.razorpay().fetchOrderPayments(attempt.providerOrderId);
      } catch {
        return mode === 'recovery' ? this.retryLater(attempt, 'PAYMENT_PROVIDER_UNAVAILABLE') : attempt;
      }
      const captured = payments.find((payment) => payment.status === 'captured');
      if (captured) {
        return this.recordCapture({
          planId: attempt.planId,
          paymentId: attempt.paymentId,
          providerPaymentId: captured.id,
          source: PAYMENT_CAPTURE_SOURCE.RECOVERY,
        });
      }
      refused = payments.some((payment) => payment.status === 'failed');
      const inFlight = payments.some((payment) => payment.status === 'authorized' || payment.status === 'created');
      if (inFlight && !this.pastGrace(attempt)) return this.retryLater(attempt, 'PAYMENT_AUTHORIZED_NOT_CAPTURED', this.graceEnd(attempt));
    }
    if (!this.holdExpired(attempt)) return this.retryLater(attempt, undefined, attempt.holdExpiresAt);
    return this.abandon(
      attempt,
      CAPACITY_RELEASE_REASON.CHECKOUT_ABANDONED,
      CHECKOUT_STATE.EXPIRED,
      refused ? this.paymentFailedPuts(attempt) : [],
    );
  }

  // --- Payment capture (client confirm, webhook, sandbox, recovery) ---------

  /**
   * The only path that credits money to an attempt. Provider truth is fetched;
   * the caller's claims (amount, status) are never trusted.
   */
  async recordCapture(input: {
    planId: string;
    paymentId: string;
    providerPaymentId: string;
    source: PaymentCaptureSource;
  }): Promise<PlanPaymentRecord> {
    let attempt = await this.requireAttempt(input.planId, input.paymentId);
    let providerOrderId = attempt.providerOrderId;
    if (attempt.provider === 'RAZORPAY') {
      const payment = await this.deps.razorpay().fetchPayment(input.providerPaymentId);
      providerOrderId = await this.assertPaymentBelongsToAttempt(attempt, payment);
      if (payment.status !== 'captured') {
        // Authorized payments are auto-captured; a failed one is not final for the order.
        this.logger.info({ event: 'plan_checkout_payment_not_captured', planId: attempt.planId, paymentId: attempt.paymentId, providerStatus: payment.status });
        return attempt;
      }
      if (payment.amount !== attempt.providerAmountMinor || payment.currency.toUpperCase() !== attempt.currency.toUpperCase()) {
        recordCheckoutMetric(CHECKOUT_METRIC.PAYMENT_AMOUNT_MISMATCH);
        await this.openException(attempt, PAYMENT_EXCEPTION_KIND.AMOUNT_MISMATCH, input.providerPaymentId, payment.amount);
        throw new BookingError('PAYMENT_AMOUNT_MISMATCH', 'Captured amount does not match the checkout', 409, 'amount', false);
      }
    } else if (input.source !== PAYMENT_CAPTURE_SOURCE.SANDBOX) {
      throw new BusinessRuleError('Sandbox checkouts can only be completed through the sandbox route');
    }

    for (let tries = 0; tries < TRANSITION_RETRIES; tries += 1) {
      if (attempt.providerPaymentId === input.providerPaymentId && isCaptured(attempt)) {
        return this.advanceQuietly(attempt);
      }
      const claim = await this.deps.checkout.getProviderPaymentClaim(attempt.provider, input.providerPaymentId);
      if (claim && claim.paymentId !== attempt.paymentId) {
        throw new BookingError('PAYMENT_ALREADY_APPLIED', 'This provider payment was applied to another checkout', 409, undefined, false);
      }
      if (isCaptured(attempt)) {
        recordCheckoutMetric(CHECKOUT_METRIC.DUPLICATE_CAPTURE);
        await this.openException(attempt, PAYMENT_EXCEPTION_KIND.DUPLICATE_CAPTURE, input.providerPaymentId, attempt.providerAmountMinor);
        return attempt;
      }
      // A renewal's capacity outlives its payment attempts; fulfilRenewal decides whether the money came too late.
      const late = !attempt.billingCycle && (isTerminal(attempt) || attempt.checkoutState === CHECKOUT_STATE.COMPENSATING);
      const now = this.now().toISOString();
      const claimPut = this.deps.checkout.claimProviderPaymentPut({
        provider: attempt.provider,
        providerPaymentId: input.providerPaymentId,
        planId: attempt.planId,
        paymentId: attempt.paymentId,
        claimedAt: now,
      });
      try {
        if (late) {
          recordCheckoutMetric(CHECKOUT_METRIC.LATE_PAYMENT);
          const recovered = await this.transition(attempt, {
            checkoutState: CHECKOUT_STATE.LATE_PAYMENT_RECOVERY,
            status: 'PAID',
            providerPaymentId: input.providerPaymentId,
            ...(providerOrderId ? { providerOrderId } : {}),
            capturedAt: now,
            captureSource: input.source,
            completedAt: now,
          }, [claimPut]);
          await this.openException(recovered, PAYMENT_EXCEPTION_KIND.LATE_PAYMENT, input.providerPaymentId, recovered.providerAmountMinor);
          return recovered;
        }
        const captured = await this.transition(attempt, {
          checkoutState: CHECKOUT_STATE.PAYMENT_CAPTURED,
          status: 'PAID',
          providerPaymentId: input.providerPaymentId,
          ...(providerOrderId ? { providerOrderId } : {}),
          capturedAt: now,
          captureSource: input.source,
          completedAt: now,
        }, [claimPut]);
        recordCheckoutMetric(CHECKOUT_METRIC.PAYMENT_CAPTURED);
        this.logger.info({ event: 'plan_checkout_payment_captured', planId: attempt.planId, paymentId: attempt.paymentId, source: input.source });
        return this.advanceQuietly(captured);
      } catch (error) {
        if (!(error instanceof AttemptRacedError) && !(error instanceof ConditionalWriteConflictError)) throw error;
        attempt = await this.reload(attempt);
      }
    }
    throw new BookingError('CHECKOUT_CONFLICT', 'Checkout changed concurrently; retry', 409, undefined, true);
  }

  /** Sandbox failure/cancel and other definitive non-payment outcomes. */
  async recordPaymentFailure(input: { planId: string; paymentId: string; cancelled: boolean }): Promise<PlanPaymentRecord> {
    const attempt = await this.requireAttempt(input.planId, input.paymentId);
    if (attempt.checkoutState !== CHECKOUT_STATE.PAYMENT_PENDING) {
      throw new BusinessRuleError(`Payment ${attempt.paymentId} is ${attempt.status}`);
    }
    await this.releaseHold(attempt, input.cancelled ? CAPACITY_RELEASE_REASON.PAYMENT_CANCELLED : CAPACITY_RELEASE_REASON.PAYMENT_FAILED);
    return this.transition(attempt, {
      checkoutState: CHECKOUT_STATE.FAILED,
      status: input.cancelled ? 'CANCELLED' : 'FAILED',
      completedAt: this.now().toISOString(),
      lastErrorCode: input.cancelled ? 'PAYMENT_CANCELLED' : 'PAYMENT_FAILED',
    }, input.cancelled ? [] : this.paymentFailedPuts(attempt));
  }

  private paymentFailedPuts(attempt: PlanPaymentRecord) {
    return paymentFailedOutbox(attempt, this.now().toISOString()).map((item) => this.deps.checkout.billingOutboxPut(item));
  }

  private async assertPaymentBelongsToAttempt(attempt: PlanPaymentRecord, payment: RazorpayPayment): Promise<string> {
    if (attempt.providerOrderId) {
      if (payment.orderId !== attempt.providerOrderId) {
        throw new BookingError('PAYMENT_ORDER_MISMATCH', 'Payment does not belong to this checkout order', 409, undefined, false);
      }
      return attempt.providerOrderId;
    }
    // The order response was lost; the receipt proves which attempt created it.
    const order = await this.deps.razorpay().fetchOrder(payment.orderId);
    if (order.receipt !== attempt.paymentId) {
      throw new BookingError('PAYMENT_ORDER_MISMATCH', 'Payment does not belong to this checkout order', 409, undefined, false);
    }
    return order.id;
  }

  private async advanceQuietly(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    try {
      return await this.advance(attempt, 'customer');
    } catch (error) {
      // Money is recorded; fulfilment continues in recovery.
      this.logger.warn({ event: 'plan_checkout_fulfilment_deferred', planId: attempt.planId, paymentId: attempt.paymentId, code: (error as BookingError)?.code });
      return this.reload(attempt);
    }
  }

  // --- Fulfilment ----------------------------------------------------------

  /**
   * Captured renewal: the reserved cycle becomes paid capacity and its visits
   * become deliverable. Availability decides races (two payments, or a payment
   * against a release); money that lost the race is kept for review.
   */
  private async fulfilRenewal(attempt: PlanPaymentRecord, billingCycle: number): Promise<PlanPaymentRecord> {
    const confirming = attempt.checkoutState === CHECKOUT_STATE.PAYMENT_CAPTURED
      ? await this.transition(attempt, { checkoutState: CHECKOUT_STATE.CAPACITY_CONFIRMING })
      : attempt;
    const renewal = await this.deps.checkout.getRenewal(attempt.planId, billingCycle);
    if (!renewal || renewal.status === RENEWAL_STATUS.RELEASED) {
      return this.setAsidePayment(confirming, PAYMENT_EXCEPTION_KIND.LATE_PAYMENT, 'RENEWAL_CYCLE_RELEASED');
    }
    if (renewal.status === RENEWAL_STATUS.PAID && renewal.paidAttemptId !== attempt.paymentId) {
      return this.setAsidePayment(confirming, PAYMENT_EXCEPTION_KIND.DUPLICATE_CAPTURE, 'RENEWAL_ALREADY_PAID');
    }
    let plan: CustomerPlanRecord;
    try {
      plan = await this.confirmRenewalCycle({
        planId: attempt.planId,
        billingCycle,
        confirmationReference: attempt.providerPaymentId ?? attempt.paymentId,
        idempotencyKey: `renewal:${attempt.paymentId}`,
      });
    } catch (error) {
      if (!isDefinitiveRejection(error)) throw error;
      const { code } = (error as CapacityReservationRejectedError).rejection;
      if (code === CAPACITY_CONTRACT_ERROR.IDEMPOTENCY_CONFLICT) {
        return this.setAsidePayment(confirming, PAYMENT_EXCEPTION_KIND.DUPLICATE_CAPTURE, 'RENEWAL_ALREADY_PAID');
      }
      const unusable: string[] = [
        CAPACITY_CONTRACT_ERROR.RENEWAL_CYCLE_RELEASED,
        CAPACITY_CONTRACT_ERROR.RENEWAL_CYCLE_NOT_RESERVED,
        CAPACITY_CONTRACT_ERROR.RESERVATION_STATE_CONFLICT,
      ];
      // Anything else (reservations switched off, supply changing) is retried by checkout recovery.
      if (!unusable.includes(code)) throw error;
      // The reservation can no longer take this money, so it must reach a person.
      return this.setAsidePayment(confirming, PAYMENT_EXCEPTION_KIND.LATE_PAYMENT, code);
    }
    const now = this.now();
    const nowIso = now.toISOString();
    const completed: PlanPaymentRecord = {
      ...confirming,
      checkoutState: CHECKOUT_STATE.COMPLETED,
      checkoutDueAt: undefined,
      updatedAt: nowIso,
      version: (confirming.version ?? 1) + 1,
    };
    try {
      return await this.deps.checkout.saveAttempt(completed, confirming.version ?? 1, [
        this.deps.checkout.renewalPut({
          ...renewal,
          status: RENEWAL_STATUS.PAID,
          paidAttemptId: attempt.paymentId,
          nextActionAt: undefined,
          version: renewal.version + 1,
          updatedAt: nowIso,
        }, renewal.version),
        ...await this.nextRenewalPuts(plan, renewal, nowIso),
        ...renewedOutbox(attempt, billingCycle, nowIso).map((item) => this.deps.checkout.billingOutboxPut(item)),
      ]);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) throw new AttemptRacedError();
      throw error;
    }
  }

  /** The renewal after a paid one, and a request to top the reserved horizon up again. */
  async nextRenewalPuts(plan: CustomerPlanRecord, paid: PlanRenewalRecord, nowIso: string) {
    if (!plan.autoRenew) return [];
    const following = await this.buildNextRenewal(plan, nowIso);
    const cycleStart = startOfDayIso(paid.cycleStartDate, planTimezone(plan));
    return [
      ...(following ? [this.deps.checkout.renewalPut(following, null)] : []),
      this.deps.checkout.horizonPut({
        planId: plan.planId,
        nextActionAt: cycleStart > nowIso ? cycleStart : nowIso,
        token: randomUUID(),
        updatedAt: nowIso,
      }),
    ];
  }

  /** Renewal record for the next unpaid cycle, or null when it exists or is not reserved yet. */
  async buildNextRenewal(plan: CustomerPlanRecord, nowIso: string): Promise<PlanRenewalRecord | null> {
    const billingCycle = lastPaidCycle(plan) + 1;
    // Plans bought before cycle dates were stored on the plan read them from the manifest.
    const cycles = plan.billingCycles
      ?? (await this.deps.capacity.getManifest(requireField(plan.capacityManifestId, 'capacityManifestId'))).manifest.billingCycles;
    const cycle = cycles.find((item) => item.billingCycle === billingCycle);
    if (!cycle || await this.deps.checkout.getRenewal(plan.planId, billingCycle)) return null;
    return buildRenewal(plan, cycle, this.deps.config(), nowIso);
  }

  /** Money that cannot be applied: recorded once for review or refund, never lost. */
  private async setAsidePayment(attempt: PlanPaymentRecord, kind: PaymentExceptionKind, code: string): Promise<PlanPaymentRecord> {
    recordCheckoutMetric(kind === PAYMENT_EXCEPTION_KIND.DUPLICATE_CAPTURE ? CHECKOUT_METRIC.DUPLICATE_CAPTURE : CHECKOUT_METRIC.LATE_PAYMENT);
    const aside = await this.transition(attempt, { checkoutState: CHECKOUT_STATE.LATE_PAYMENT_RECOVERY, lastErrorCode: code });
    await this.openException(aside, kind, aside.providerPaymentId ?? aside.paymentId, aside.providerAmountMinor);
    return aside;
  }

  /**
   * Whether a renewal cycle can still turn out paid. Asks the provider about every
   * order opened for it, so capacity is never given back over a missed notification.
   */
  async settleRenewalPayments(planId: string, billingCycle: number): Promise<'paid' | 'captured' | 'pending' | 'unpaid'> {
    const attempts = (await this.deps.plans.listPayments(planId)).filter((payment) => payment.billingCycle === billingCycle);
    let outcome: 'pending' | 'unpaid' = 'unpaid';
    for (const listed of attempts) {
      let attempt = listed;
      if (!isTerminal(attempt) && attempt.checkoutState !== CHECKOUT_STATE.LATE_PAYMENT_RECOVERY) attempt = await this.advance(attempt, 'recovery');
      if (isTerminal(attempt) && !isCaptured(attempt) && attempt.provider === 'RAZORPAY' && attempt.providerOrderId) {
        // Throws when the provider cannot be reached; the caller tries again later.
        const captured = (await this.deps.razorpay().fetchOrderPayments(attempt.providerOrderId)).find((payment) => payment.status === 'captured');
        if (captured) {
          attempt = await this.recordCapture({ planId, paymentId: attempt.paymentId, providerPaymentId: captured.id, source: PAYMENT_CAPTURE_SOURCE.RECOVERY });
        }
      }
      if (attempt.checkoutState === CHECKOUT_STATE.COMPLETED) return 'paid';
      if (attempt.checkoutState === CHECKOUT_STATE.LATE_PAYMENT_RECOVERY) continue;
      if (attempt.capturedAt) return 'captured';
      if (!isTerminal(attempt)) outcome = 'pending';
    }
    return outcome;
  }

  private async confirmCapacity(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    const confirming = attempt.checkoutState === CHECKOUT_STATE.PAYMENT_CAPTURED
      ? await this.transition(attempt, { checkoutState: CHECKOUT_STATE.CAPACITY_CONFIRMING })
      : attempt;
    try {
      await this.deps.capacity.confirm({
        reservationId: requireField(confirming.reservationId, 'reservationId'),
        paymentAttemptId: confirming.paymentId,
        confirmationReference: confirming.providerPaymentId ?? confirming.paymentId,
        paidBillingCycles: [1],
        idempotencyKey: `confirm:${confirming.paymentId}`,
      });
    } catch (error) {
      if (error instanceof CapacityReservationRejectedError
        && error.rejection.code === CAPACITY_CONTRACT_ERROR.RESERVATION_ALREADY_CONFIRMED) {
        // Confirmed by an earlier delivery of this same attempt.
      } else if (error instanceof CapacityReservationRejectedError && (
        error.rejection.code === CAPACITY_CONTRACT_ERROR.RESERVATION_EXPIRED
        || error.rejection.code === CAPACITY_CONTRACT_ERROR.RESERVATION_RELEASED
      )) {
        recordCheckoutMetric(CHECKOUT_METRIC.LATE_PAYMENT);
        const late = await this.transition(confirming, {
          checkoutState: CHECKOUT_STATE.LATE_PAYMENT_RECOVERY,
          lastErrorCode: error.rejection.code,
        });
        await this.openException(late, PAYMENT_EXCEPTION_KIND.LATE_PAYMENT, late.providerPaymentId ?? late.paymentId, late.providerAmountMinor);
        return late;
      } else {
        throw error;
      }
    }
    recordCheckoutMetric(CHECKOUT_METRIC.CAPACITY_CONFIRMED);
    return this.transition(confirming, { checkoutState: CHECKOUT_STATE.VISITS_MATERIALIZING });
  }

  /**
   * Writes one visit per manifest line (deterministic ids, chunked, absent-only),
   * proves completeness, then activates the plan with its outbox in one transaction.
   */
  private async materializeAndActivate(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    const plan = await this.requirePlan(attempt.planId);
    if (plan.status !== 'PENDING_PAYMENT') {
      if (plan.activeCheckoutAttemptId === attempt.paymentId) {
        return this.transition(attempt, { checkoutState: CHECKOUT_STATE.COMPLETED });
      }
      // Another attempt already activated this plan: this money must be reviewed, not applied twice.
      recordCheckoutMetric(CHECKOUT_METRIC.DUPLICATE_CAPTURE);
      const duplicate = await this.transition(attempt, {
        checkoutState: CHECKOUT_STATE.LATE_PAYMENT_RECOVERY,
        lastErrorCode: 'PLAN_ALREADY_PAID',
      });
      await this.openException(duplicate, PAYMENT_EXCEPTION_KIND.DUPLICATE_CAPTURE, duplicate.providerPaymentId ?? duplicate.paymentId, duplicate.providerAmountMinor);
      return duplicate;
    }
    const manifestId = requireField(attempt.manifestId, 'manifestId');
    const manifest = await this.deps.capacity.getManifest(manifestId);
    if (manifest.manifest.checksum !== attempt.manifestChecksum) {
      throw new BookingError('MANIFEST_CHECKSUM_MISMATCH', 'Manifest changed after it was held', 409, undefined, false);
    }
    const now = this.now().toISOString();
    const paidBillingCycles = [1];
    const visits = visitsFromManifest({
      plan,
      manifest,
      reservationId: requireField(attempt.reservationId, 'reservationId'),
      paidBillingCycles,
      now,
    });
    const job: VisitMaterializationJobRecord = (await this.deps.checkout.getMaterializationJob(plan.planId, manifestId)) ?? {
      planId: plan.planId,
      manifestId,
      reservationId: requireField(attempt.reservationId, 'reservationId'),
      checkoutAttemptId: attempt.paymentId,
      expectedVisits: visits.length,
      writtenVisits: 0,
      status: MATERIALIZATION_STATUS.IN_PROGRESS,
      createdAt: now,
      updatedAt: now,
    };
    await this.deps.checkout.putMaterializationJob({ ...job, updatedAt: now });

    const counts = visitsByCycle(manifest.lines);
    const billingCycles = withVisitCounts(
      manifest.manifest.billingCycles.map(({ billingCycle, startDate, endDateExclusive }) => ({ billingCycle, startDate, endDateExclusive })),
      counts,
    );
    // Everything reserved is counted and checked above; a rolling plan stores only the visits of its first days.
    const rolling = rollingForNewPlan(this.deps.config().visitGeneration, plan.location.communityId)
      ? this.deps.generation.begin({
          plan: { ...plan, vendorId: manifest.manifest.vendorId, billingCycles },
          terms: termsFromManifest(plan, manifest.manifest),
          reserved: visits,
          reason: 'purchase',
          now,
        })
      : undefined;
    const stored = rolling?.visits ?? visits;
    await this.writeMissingVisits(plan.planId, stored);

    const paidVisits = visits.filter((visit) => visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID);
    const firstJobId = plan.firstJobId ?? paidVisits[0]?.visitId ?? visits[0].visitId;
    if (!plan.firstJobId) {
      try {
        await this.deps.bookings.createPackageLinkedBooking(buildFirstJobBooking(plan, firstJobId, now));
      } catch (error) {
        if (!(error instanceof ConditionalWriteConflictError)) throw error;
      }
    }
    const planned = manifest.manifest.visitWindow.preferredDays as VisitDay[];
    const chosenDays = planned.length > 0 && planned.length < (plan.visitWindow.preferredDays?.length ?? 0) ? planned : undefined;
    const activated: CustomerPlanRecord = {
      ...plan,
      ...rolling?.patch,
      status: 'AWAITING_FIRST_JOB',
      paymentStatus: 'PAID',
      firstJobId,
      activatedAt: now,
      ...(plan.validityDays ? { validUntil: validityEndsAt(now, plan.validityDays) } : {}),
      ...progressFields(computeVisitProgress(paidVisits)),
      // Days Availability chose for a package that leaves the choice open.
      ...(chosenDays ? { preferredServiceDays: chosenDays, visitWindow: { ...plan.visitWindow, preferredDays: chosenDays } } : {}),
      capacityEngine: CAPACITY_ENGINE.V2,
      capacityReservationId: attempt.reservationId,
      capacityManifestId: manifestId,
      paidBillingCycles,
      billingCycleCount: manifest.manifest.billingCycleCount,
      billingCycles,
      updatedAt: now,
      version: plan.version + 1,
    };
    const completed: PlanPaymentRecord = {
      ...attempt,
      checkoutState: CHECKOUT_STATE.COMPLETED,
      checkoutDueAt: undefined,
      updatedAt: now,
      version: (attempt.version ?? 1) + 1,
    };
    const renewal = activated.autoRenew ? await this.buildNextRenewal(activated, now) : null;
    try {
      await this.deps.checkout.activate({
        ...(renewal ? { renewal } : {}),
        ...(rolling ? { schedule: rolling.items } : {}),
        plan: activated,
        expectedPlanVersion: plan.version,
        attempt: completed,
        expectedAttemptVersion: attempt.version ?? 1,
        job: { ...job, expectedVisits: stored.length, writtenVisits: stored.length, updatedAt: now },
        outbox: {
          entityType: 'CustomerPlanActivationOutbox',
          eventId: randomUUID(),
          idempotencyKey: customerPlanActivatedIdempotencyKey(plan.planId),
          correlationId: attempt.paymentId,
          payload: {
            planId: plan.planId,
            customerId: plan.customerId,
            vendorId: plan.vendorId,
            offeringId: plan.offeringId || plan.packageId,
            ...(plan.location.communityId ? { communityId: plan.location.communityId } : {}),
            capacityEngine: CAPACITY_ENGINE.V2,
            checkoutAttemptId: attempt.paymentId,
            ...(attempt.reservationId ? { reservationId: attempt.reservationId } : {}),
            manifestId,
            paidBillingCycles,
            visitCount: paidVisits.length,
            activatedAt: now,
            ...firstServiceDateField(paidVisits),
          },
        },
      });
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) throw new AttemptRacedError();
      throw error;
    }
    recordCheckoutMetric(CHECKOUT_METRIC.PLAN_ACTIVATED);
    this.logger.info({ event: 'plan_checkout_plan_activated', planId: plan.planId, paymentId: attempt.paymentId, visits: stored.length, reservedVisits: visits.length, paidVisits: paidVisits.length });
    return completed;
  }

  /** Absent-only writes of deterministic visits; safe to repeat and to race. */
  private async writeMissingVisits(planId: string, visits: PackageVisitRecord[]): Promise<void> {
    const chunkSize = this.deps.config().materializationChunkSize;
    let present = await this.deps.checkout.listPlanVisitIds(planId);
    for (let pass = 0; pass < 3; pass += 1) {
      const missing = visits.filter((visit) => !present.has(visit.visitId));
      if (missing.length === 0) break;
      for (let i = 0; i < missing.length; i += chunkSize) {
        try {
          await this.deps.checkout.putVisitChunk(missing.slice(i, i + chunkSize));
        } catch (error) {
          if (!(error instanceof ConditionalWriteConflictError)) throw error;
          // A concurrent materializer wrote some of these rows; re-list and continue.
          break;
        }
      }
      present = await this.deps.checkout.listPlanVisitIds(planId);
    }
    const stillMissing = visits.filter((visit) => !present.has(visit.visitId)).length;
    if (stillMissing > 0) {
      throw new BookingError('VISIT_MATERIALIZATION_INCOMPLETE', `${stillMissing} visits are not yet written`, 503, undefined, true);
    }
    recordCheckoutMetric(CHECKOUT_METRIC.VISITS_MATERIALIZED, visits.length);
  }

  /** Adds the reserved (unpaid) visits of cycles Availability added after the first horizon. */
  async applyExtensions(plan: CustomerPlanRecord, extensions: readonly CapacityRenewalExtension[]): Promise<CustomerPlanRecord> {
    const missing = extensions.filter((extension) => extension.billingCycle > (plan.billingCycleCount ?? 1));
    if (missing.length === 0) return plan;
    const now = this.now().toISOString();
    const manifests = new Map<number, CapacityManifestWithLines>();
    for (const extension of missing) manifests.set(extension.billingCycle, await this.deps.capacity.getManifest(extension.manifestId));
    const added = missing.map(({ billingCycle, startDate, endDateExclusive }) => ({
      billingCycle,
      startDate,
      endDateExclusive,
      visitsByService: visitsByCycle(manifests.get(billingCycle)!.lines).get(billingCycle) ?? {},
    }));
    if (isRolling(plan)) {
      const extended = await this.deps.generation.changePlan(plan.planId, (current) => {
        const cycles = added.filter((cycle) => cycle.billingCycle > (current.billingCycleCount ?? 1));
        // A plan that stopped renewing meanwhile keeps nothing of these cycles.
        if (cycles.length === 0 || !current.autoRenew || current.cancellation) return null;
        return {
          ...current,
          billingCycleCount: Math.max(...cycles.map((cycle) => cycle.billingCycle)),
          billingCycles: [...(current.billingCycles ?? []), ...cycles],
        };
      });
      return this.afterRun(extended);
    }
    for (const extension of missing) {
      const manifest = manifests.get(extension.billingCycle)!;
      await this.writeMissingVisits(plan.planId, visitsFromManifest({
        plan,
        manifest,
        reservationId: requireField(plan.capacityReservationId, 'capacityReservationId'),
        paidBillingCycles: plan.paidBillingCycles ?? [1],
        now,
        firstOrdinal: Math.min(...manifest.lines.map((line) => line.ordinal)),
      }));
    }
    const next: CustomerPlanRecord = {
      ...plan,
      billingCycleCount: Math.max(...missing.map((extension) => extension.billingCycle)),
      ...(plan.billingCycles
        ? { billingCycles: [...plan.billingCycles, ...added] }
        : {}),
      version: plan.version + 1,
      updatedAt: now,
    };
    await this.deps.checkout.saveVisitsWithPlan({ visits: [], plan: { next, expectedVersion: plan.version } });
    return next;
  }

  // --- Disposition (Availability asks before expiring a hold) --------------

  async disposition(paymentAttemptId: string): Promise<PlanPaymentDispositionResult> {
    const attempt = await this.deps.checkout.findAttemptById(paymentAttemptId);
    return {
      paymentAttemptId,
      disposition: attempt ? dispositionOf(attempt) : CAPACITY_PAYMENT_DISPOSITION.NO_PAYMENT_INITIATED,
      observedAt: this.now().toISOString(),
    };
  }

  // --- Recovery -------------------------------------------------------------

  async recoverDue(limit = this.deps.config().recoveryBatchSize): Promise<{ processed: number; failed: number }> {
    const due = await this.deps.checkout.listDueAttempts(this.now().toISOString(), limit);
    let failed = 0;
    for (const ref of due) {
      recordCheckoutMetric(CHECKOUT_METRIC.RECOVERY_RUN);
      try {
        const attempt = await this.deps.checkout.getAttempt(ref.planId, ref.paymentId);
        if (attempt) await this.advance(attempt, 'recovery');
      } catch (error) {
        failed += 1;
        this.logger.error({ event: 'plan_checkout_recovery_failed', planId: ref.planId, paymentId: ref.paymentId, code: (error as BookingError)?.code, error });
        await this.bumpRecovery(ref.planId, ref.paymentId, (error as BookingError)?.code ?? 'UNEXPECTED').catch(() => undefined);
      }
    }
    return { processed: due.length, failed };
  }

  /** Late payment: manual review unless the approved refund policy is configured. */
  async applyLatePaymentPolicy(exception: PaymentExceptionRecord): Promise<PaymentExceptionRecord> {
    if (exception.status !== PAYMENT_EXCEPTION_STATUS.OPEN) return exception;
    const policy = this.deps.config().latePaymentPolicy;
    const refundable = exception.kind === PAYMENT_EXCEPTION_KIND.LATE_PAYMENT || exception.kind === PAYMENT_EXCEPTION_KIND.DUPLICATE_CAPTURE;
    if (policy !== LATE_PAYMENT_RECOVERY_POLICY.REFUND || !refundable || exception.provider !== 'RAZORPAY') return exception;
    const requested: PaymentExceptionRecord = {
      ...exception,
      status: PAYMENT_EXCEPTION_STATUS.REFUND_REQUESTED,
      updatedAt: this.now().toISOString(),
      version: exception.version + 1,
    };
    // Persist intent first so a crash cannot issue a second refund for the same exception.
    await this.deps.checkout.saveException(requested, exception.version);
    const refund = await this.deps.razorpay().createRefund({
      paymentId: exception.providerPaymentId,
      amountPaise: exception.amountMinor,
      receipt: exception.exceptionId,
      notes: { planId: exception.planId, paymentId: exception.paymentId, reason: exception.kind },
    });
    recordCheckoutMetric(CHECKOUT_METRIC.REFUND_REQUESTED);
    const refunded = { ...requested, refundId: refund.id, updatedAt: this.now().toISOString(), version: requested.version + 1 };
    await this.deps.checkout.saveException(refunded, requested.version);
    return refunded;
  }

  // --- Renewal --------------------------------------------------------------

  /** Records a paid renewal cycle: capacity sold, reserved visits become deliverable. */
  async confirmRenewalCycle(input: {
    planId: string;
    billingCycle: number;
    confirmationReference: string;
    idempotencyKey: string;
  }): Promise<CustomerPlanRecord> {
    const plan = await this.requireV2Plan(input.planId);
    await this.deps.capacity.confirmRenewalCycle({
      reservationId: requireField(plan.capacityReservationId, 'capacityReservationId'),
      billingCycle: input.billingCycle,
      confirmationReference: input.confirmationReference,
      idempotencyKey: input.idempotencyKey,
    });
    if (isRolling(plan)) {
      const paid = await this.deps.generation.changePlan(plan.planId, (current) => (current.paidBillingCycles?.includes(input.billingCycle)
        ? null
        : {
            ...current,
            paidBillingCycles: withPaidCycle(current, input.billingCycle),
            ...(current.activatedAt && current.validityDays
              ? { validUntil: validityEndsAt(current.activatedAt, current.validityDays * withPaidCycle(current, input.billingCycle).length) }
              : {}),
          }));
      recordCheckoutMetric(CHECKOUT_METRIC.RENEWAL_CONFIRMED);
      return this.afterRun(paid);
    }
    const updated = await this.flipCycleVisits(plan, (visit) => visit.billingCycle === input.billingCycle
      && visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.RENEWAL_RESERVED, (visit, now) => ({
      ...visit,
      entitlementStatus: VISIT_ENTITLEMENT_STATUS.PAID,
      updatedAt: now,
      version: visit.version + 1,
    }), (current) => withPaidCycle(current, input.billingCycle), plan.activatedAt && plan.validityDays
      ? { validUntil: validityEndsAt(plan.activatedAt, plan.validityDays * withPaidCycle(plan, input.billingCycle).length) }
      : {});
    recordCheckoutMetric(CHECKOUT_METRIC.RENEWAL_CONFIRMED);
    return updated;
  }

  /** Releases unpaid renewal cycles: capacity returns to sale, reserved visits are cancelled. */
  async releaseRenewalCycles(input: {
    planId: string;
    fromBillingCycle: number;
    reason: CapacityRenewalReleaseReason;
    idempotencyKey: string;
  }): Promise<CustomerPlanRecord> {
    const plan = await this.requireV2Plan(input.planId);
    await this.deps.capacity.releaseRenewalCycles({
      reservationId: requireField(plan.capacityReservationId, 'capacityReservationId'),
      fromBillingCycle: input.fromBillingCycle,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
    });
    if (isRolling(plan)) {
      const ended = await this.deps.generation.changePlan(plan.planId, (current) => (current.autoRenew ? { ...current, autoRenew: false } : null));
      recordCheckoutMetric(CHECKOUT_METRIC.RENEWAL_RELEASED);
      return this.afterRun(ended);
    }
    const updated = await this.flipCycleVisits(plan, (visit) => (visit.billingCycle ?? 1) >= input.fromBillingCycle
      && visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.RENEWAL_RESERVED, (visit, now) => ({
      ...withoutCrewAssignment(visit),
      entitlementStatus: VISIT_ENTITLEMENT_STATUS.RELEASED,
      status: PACKAGE_VISIT_STATUS.CANCELLED,
      cancelledAt: now,
      cancelledBy: 'system',
      cancelReason: `renewal:${input.reason}`,
      updatedAt: now,
      version: visit.version + 1,
    }), (current) => current.paidBillingCycles ?? [1], input.reason === CAPACITY_RENEWAL_RELEASE_REASON.AUTO_RENEW_DISABLED
      || input.reason === CAPACITY_RENEWAL_RELEASE_REASON.RENEWAL_NOT_PAID
      ? { autoRenew: false }
      : {});
    recordCheckoutMetric(CHECKOUT_METRIC.RENEWAL_RELEASED);
    return updated;
  }

  /** A captured renewal payment must become a paid cycle before anything takes later cycles away. */
  async assertNoRenewalFinishing(plan: CustomerPlanRecord): Promise<void> {
    const nextCycle = lastPaidCycle(plan) + 1;
    const paying = (await this.deps.plans.listPayments(plan.planId)).some((payment) => payment.billingCycle === nextCycle
      && isCaptured(payment) && payment.checkoutState !== CHECKOUT_STATE.LATE_PAYMENT_RECOVERY);
    if (paying) {
      throw new BookingError('RENEWAL_PAYMENT_IN_PROGRESS', 'A renewal payment is being completed; retry shortly', 409, undefined, true);
    }
  }

  /**
   * Customer turns auto-renewal off: paid visits stay, every later cycle is given
   * back. Safe to repeat; an interrupted run finishes on the next call.
   */
  async disableAutoRenew(plan: CustomerPlanRecord): Promise<CustomerPlanRecord> {
    if (!plan.autoRenew) return plan;
    if (plan.paymentStatus !== 'PAID' || !plan.capacityReservationId) {
      throw new BookingError('PLAN_NOT_PAID', 'Auto-renewal can be turned off after the plan is paid', 409, 'planId', false);
    }
    await this.assertNoRenewalFinishing(plan);
    try {
      return await this.releaseRenewalCycles({
        planId: plan.planId,
        fromBillingCycle: lastPaidCycle(plan) + 1,
        reason: CAPACITY_RENEWAL_RELEASE_REASON.AUTO_RENEW_DISABLED,
        idempotencyKey: `autoRenewOff:${plan.planId}`,
      });
    } catch (error) {
      if (!(error instanceof ConditionalWriteConflictError)) throw error;
      throw new BookingError('PLAN_VERSION_CONFLICT', 'The plan changed at the same time; retry', 409, undefined, true);
    }
  }

  /** The change is committed; bring the visit records in line now rather than at the next dispatch. */
  private async afterRun(plan: CustomerPlanRecord): Promise<CustomerPlanRecord> {
    await this.deps.generation.runQuietly(plan.planId);
    return (await this.deps.plans.getPlan(plan.planId, { consistent: true })) ?? plan;
  }

  private async flipCycleVisits(
    plan: CustomerPlanRecord,
    match: (visit: PackageVisitRecord) => boolean,
    change: (visit: PackageVisitRecord, now: string) => PackageVisitRecord,
    paidCycles: (plan: CustomerPlanRecord) => number[],
    patch: Partial<Pick<CustomerPlanRecord, 'autoRenew' | 'validUntil'>> = {},
  ): Promise<CustomerPlanRecord> {
    const now = this.now().toISOString();
    const visits = await this.deps.plans.listVisits(plan.planId);
    const targets = visits.filter(match);
    // Visits first (chunked); the plan write last so a retry re-derives the same targets.
    for (let i = 0; i < targets.length; i += 40) {
      await this.deps.checkout.saveVisitsWithPlan({
        visits: targets.slice(i, i + 40).map((visit) => ({ next: change(visit, now), expectedVersion: visit.version })),
      });
    }
    const after = visits.map((visit) => (match(visit) ? change(visit, now) : visit));
    const paidVisits = after.filter((visit) => visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID);
    const next: CustomerPlanRecord = {
      ...plan,
      ...patch,
      paidBillingCycles: paidCycles(plan),
      ...progressFields(computeVisitProgress(paidVisits)),
      updatedAt: now,
      version: plan.version + 1,
    };
    await this.deps.checkout.saveVisitsWithPlan({ visits: [], plan: { next, expectedVersion: plan.version } });
    return next;
  }

  // --- Internals ------------------------------------------------------------

  private async transition(
    attempt: PlanPaymentRecord,
    patch: Partial<PlanPaymentRecord> & { checkoutState: CheckoutState },
    extra: Parameters<PlanCheckoutRepository['saveAttempt']>[2] = [],
  ): Promise<PlanPaymentRecord> {
    const now = this.now();
    const version = attempt.version ?? 1;
    const next: PlanPaymentRecord = {
      ...attempt,
      ...patch,
      version: version + 1,
      updatedAt: now.toISOString(),
    };
    next.checkoutDueAt = this.dueAt(next, now);
    try {
      return await this.deps.checkout.saveAttempt(next, version, extra);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) throw new AttemptRacedError();
      throw error;
    }
  }

  private dueAt(attempt: PlanPaymentRecord, now: Date): string | undefined {
    switch (attempt.checkoutState) {
      case CHECKOUT_STATE.PAYMENT_PENDING:
        return attempt.holdExpiresAt;
      case CHECKOUT_STATE.CREATED:
      case CHECKOUT_STATE.ALLOCATION_PREPARING:
      case CHECKOUT_STATE.CAPACITY_HOLDING:
      case CHECKOUT_STATE.CAPACITY_HELD:
      case CHECKOUT_STATE.PAYMENT_ORDER_CREATING:
        return new Date(now.getTime() + ABANDONED_AFTER_MS).toISOString();
      case CHECKOUT_STATE.PAYMENT_CAPTURED:
      case CHECKOUT_STATE.CAPACITY_CONFIRMING:
      case CHECKOUT_STATE.VISITS_MATERIALIZING:
      case CHECKOUT_STATE.COMPENSATING:
        return new Date(now.getTime() + RETRY_SOON_MS).toISOString();
      default:
        return undefined;
    }
  }

  private async fail(
    attempt: PlanPaymentRecord,
    code: string,
    error: BookingError,
    options: { released?: boolean } = {},
  ): Promise<never> {
    if (!options.released && attempt.reservationId) {
      await this.releaseHold(attempt, CAPACITY_RELEASE_REASON.OPERATIONAL).catch(() => undefined);
    }
    recordCheckoutMetric(CHECKOUT_METRIC.ATTEMPT_FAILED);
    await this.transition(attempt, {
      checkoutState: CHECKOUT_STATE.FAILED,
      status: 'FAILED',
      completedAt: this.now().toISOString(),
      lastErrorCode: code,
    });
    throw error;
  }

  /** Releases any hold, then ends the attempt. A failed release leaves it COMPENSATING for recovery. */
  private async abandon(
    attempt: PlanPaymentRecord,
    reason: CapacityReleaseReason,
    terminal: CheckoutState = CHECKOUT_STATE.EXPIRED,
    extra: Parameters<PlanCheckoutRepository['saveAttempt']>[2] = [],
  ): Promise<PlanPaymentRecord> {
    const compensating = await this.transition(attempt, { checkoutState: CHECKOUT_STATE.COMPENSATING, lastErrorCode: reason }, extra);
    return this.finishCompensation(compensating, reason, terminal);
  }

  private async finishCompensation(
    attempt: PlanPaymentRecord,
    reason: CapacityReleaseReason = CAPACITY_RELEASE_REASON.CHECKOUT_ABANDONED,
    terminal: CheckoutState = CHECKOUT_STATE.EXPIRED,
  ): Promise<PlanPaymentRecord> {
    await this.releaseHold(attempt, reason);
    recordCheckoutMetric(CHECKOUT_METRIC.ATTEMPT_EXPIRED);
    return this.transition(attempt, {
      checkoutState: terminal,
      status: 'EXPIRED',
      completedAt: this.now().toISOString(),
    });
  }

  private async releaseHold(attempt: PlanPaymentRecord, reason: CapacityReleaseReason): Promise<void> {
    // A failed renewal payment keeps the cycle reserved until payBy; the renewal worker gives it back.
    if (attempt.billingCycle) return;
    const reservationId = attempt.reservationId
      ?? (await this.deps.capacity.findByPaymentAttempt(attempt.paymentId))?.reservationId;
    if (!reservationId) return;
    try {
      await this.deps.capacity.release({
        reservationId,
        paymentAttemptId: attempt.paymentId,
        reason,
        idempotencyKey: `release:${attempt.paymentId}`,
      });
    } catch (error) {
      if (error instanceof CapacityReservationRejectedError && (
        error.rejection.code === CAPACITY_CONTRACT_ERROR.RESERVATION_RELEASED
        || error.rejection.code === CAPACITY_CONTRACT_ERROR.RESERVATION_EXPIRED
        || error.rejection.code === CAPACITY_CONTRACT_ERROR.RESERVATION_FAILED
      )) return;
      throw error;
    }
  }

  private async deferUncertain(attempt: PlanPaymentRecord, error: unknown, mode: AdvanceMode): Promise<PlanPaymentRecord> {
    const code = (error as BookingError)?.code ?? 'UNKNOWN';
    recordCheckoutMetric(error instanceof PaymentOrderUnknownError ? CHECKOUT_METRIC.ORDER_OUTCOME_UNKNOWN : CHECKOUT_METRIC.CAPACITY_OUTCOME_UNKNOWN);
    this.logger.warn({ event: 'plan_checkout_outcome_unknown', planId: attempt.planId, paymentId: attempt.paymentId, state: attempt.checkoutState, code });
    const current = await this.reload(attempt);
    const deferred = await this.retryLater(current, code);
    if (mode === 'customer') throw new CheckoutPendingError(deferred);
    return deferred;
  }

  private async retryLater(attempt: PlanPaymentRecord, code?: string, dueAt?: string): Promise<PlanPaymentRecord> {
    const recoveryAttempts = (attempt.recoveryAttempts ?? 0) + 1;
    const now = this.now();
    if (recoveryAttempts > MAX_RECOVERY_ATTEMPTS) {
      recordCheckoutMetric(CHECKOUT_METRIC.RECONCILIATION_REQUIRED);
      this.logger.error({ event: 'plan_checkout_reconciliation_required', planId: attempt.planId, paymentId: attempt.paymentId, state: attempt.checkoutState, code });
      return this.saveRaw(attempt, { checkoutState: CHECKOUT_STATE.RECONCILIATION_REQUIRED, checkoutDueAt: undefined, lastErrorCode: code, recoveryAttempts });
    }
    const backoffMs = Math.min(RETRY_SOON_MS * 2 ** Math.min(recoveryAttempts - 1, 6), 30 * 60 * 1000);
    return this.saveRaw(attempt, {
      checkoutDueAt: dueAt && Date.parse(dueAt) > now.getTime() ? dueAt : new Date(now.getTime() + backoffMs).toISOString(),
      recoveryAttempts,
      ...(code ? { lastErrorCode: code } : {}),
    });
  }

  private async bumpRecovery(planId: string, paymentId: string, code: string): Promise<void> {
    const attempt = await this.deps.checkout.getAttempt(planId, paymentId);
    if (attempt && !isTerminal(attempt)) await this.retryLater(attempt, code);
  }

  /** Same-state save (due time, counters); never changes the state machine position. */
  private async saveRaw(attempt: PlanPaymentRecord, patch: Partial<PlanPaymentRecord>): Promise<PlanPaymentRecord> {
    const version = attempt.version ?? 1;
    const next = { ...attempt, ...patch, version: version + 1, updatedAt: this.now().toISOString() };
    try {
      return await this.deps.checkout.saveAttempt(next, version);
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return this.reload(attempt);
      throw error;
    }
  }

  private async openException(attempt: PlanPaymentRecord, kind: PaymentExceptionKind, providerPaymentId: string, amountMinor: number) {
    const now = this.now().toISOString();
    const record: PaymentExceptionRecord = {
      exceptionId: `${kind}:${providerPaymentId}`,
      planId: attempt.planId,
      paymentId: attempt.paymentId,
      customerId: attempt.customerId,
      kind,
      status: PAYMENT_EXCEPTION_STATUS.OPEN,
      provider: attempt.provider,
      providerPaymentId,
      ...(attempt.providerOrderId ? { providerOrderId: attempt.providerOrderId } : {}),
      amountMinor,
      currency: attempt.currency,
      policy: this.deps.config().latePaymentPolicy,
      createdAt: now,
      updatedAt: now,
      version: 1,
    };
    const opened = await this.deps.checkout.openException(record);
    this.logger.warn({ event: 'plan_payment_exception_opened', planId: attempt.planId, paymentId: attempt.paymentId, kind, opened });
    if (opened && kind !== PAYMENT_EXCEPTION_KIND.AMOUNT_MISMATCH) {
      await this.applyLatePaymentPolicy(record).catch((error) => {
        this.logger.error({ event: 'plan_payment_refund_failed', planId: attempt.planId, paymentId: attempt.paymentId, kind, code: (error as BookingError)?.code });
      });
    }
  }

  private abandoned(attempt: PlanPaymentRecord): boolean {
    return this.now().getTime() - Date.parse(attempt.updatedAt) >= ABANDONED_AFTER_MS;
  }

  private holdExpired(attempt: PlanPaymentRecord): boolean {
    return Boolean(attempt.holdExpiresAt) && Date.parse(attempt.holdExpiresAt!) <= this.now().getTime();
  }

  private graceEnd(attempt: PlanPaymentRecord): string {
    return new Date(Date.parse(attempt.holdExpiresAt ?? attempt.expiresAt) + this.deps.config().paymentPendingGraceSeconds * 1000).toISOString();
  }

  private pastGrace(attempt: PlanPaymentRecord): boolean {
    return Date.parse(this.graceEnd(attempt)) <= this.now().getTime();
  }

  private async reload(attempt: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    return this.requireAttempt(attempt.planId, attempt.paymentId);
  }

  private async requireAttempt(planId: string, paymentId: string): Promise<PlanPaymentRecord> {
    const attempt = await this.deps.checkout.getAttempt(planId, paymentId);
    if (!attempt) throw new NotFoundError(`Payment ${paymentId} not found`);
    if (attempt.capacityEngine !== CAPACITY_ENGINE.V2) throw new BusinessRuleError('Payment is not a V2 checkout');
    return attempt;
  }

  private async requirePlan(planId: string): Promise<CustomerPlanRecord> {
    const plan = await this.deps.plans.getPlan(planId);
    if (!plan) throw new NotFoundError(`Plan with ID ${planId} not found`);
    return plan;
  }

  private async requireV2Plan(planId: string): Promise<CustomerPlanRecord> {
    const plan = await this.requirePlan(planId);
    if (plan.capacityEngine !== CAPACITY_ENGINE.V2 || !plan.capacityReservationId) {
      throw new BusinessRuleError('Plan is not backed by V2 capacity');
    }
    return plan;
  }

  private now(): Date {
    return this.deps.clock();
  }
}

class AttemptRacedError extends Error {
  constructor() {
    super('Checkout attempt changed concurrently');
    this.name = 'AttemptRacedError';
  }
}

class PaymentOrderUnknownError extends BookingError {
  constructor() {
    super('PAYMENT_PROVIDER_UNAVAILABLE', 'Payment order outcome is unknown; it will be reconciled', 503, undefined, true);
    this.name = 'PaymentOrderUnknownError';
  }
}

function firstServiceDateField(visits: Array<{ serviceDate?: string }>): { firstServiceDate: string } | Record<string, never> {
  const firstServiceDate = visits
    .map((visit) => visit.serviceDate)
    .filter((date): date is string => Boolean(date && /^\d{4}-\d{2}-\d{2}$/.test(date)))
    .sort()[0];
  return firstServiceDate ? { firstServiceDate } : {};
}

function withPaidCycle(plan: CustomerPlanRecord, billingCycle: number): number[] {
  return [...new Set([...(plan.paidBillingCycles ?? [1]), billingCycle])].sort((a, b) => a - b);
}

export function isTerminal(attempt: PlanPaymentRecord): boolean {
  return attempt.checkoutState === CHECKOUT_STATE.FAILED
    || attempt.checkoutState === CHECKOUT_STATE.EXPIRED
    || attempt.checkoutState === CHECKOUT_STATE.COMPLETED;
}

function isCaptured(attempt: PlanPaymentRecord): boolean {
  return Boolean(attempt.checkoutState && CAPTURED_CHECKOUT_STATES.has(attempt.checkoutState));
}

function isUncertain(error: unknown): boolean {
  if (error instanceof CapacityOutcomeUnknownError || error instanceof PaymentOrderUnknownError) return true;
  if (error instanceof CapacityReservationRejectedError) {
    return error.rejection.statusCode >= 500 || error.rejection.code === CAPACITY_CONTRACT_ERROR.RESERVATION_IN_PROGRESS;
  }
  return error instanceof BookingError && error.code === 'VISIT_MATERIALIZATION_INCOMPLETE';
}

function isDefinitiveRejection(error: unknown): boolean {
  return error instanceof CapacityReservationRejectedError && !isUncertain(error);
}

export function dispositionOf(attempt: PlanPaymentRecord): CapacityPaymentDisposition {
  switch (attempt.checkoutState) {
    case CHECKOUT_STATE.CREATED:
    case CHECKOUT_STATE.ALLOCATION_PREPARING:
    case CHECKOUT_STATE.CAPACITY_HOLDING:
    case CHECKOUT_STATE.CAPACITY_HELD:
      return CAPACITY_PAYMENT_DISPOSITION.NO_PAYMENT_INITIATED;
    case CHECKOUT_STATE.PAYMENT_PENDING:
      return CAPACITY_PAYMENT_DISPOSITION.PENDING;
    case CHECKOUT_STATE.PAYMENT_CAPTURED:
    case CHECKOUT_STATE.CAPACITY_CONFIRMING:
    case CHECKOUT_STATE.VISITS_MATERIALIZING:
    case CHECKOUT_STATE.COMPLETED:
    case CHECKOUT_STATE.LATE_PAYMENT_RECOVERY:
      return CAPACITY_PAYMENT_DISPOSITION.CAPTURED;
    case CHECKOUT_STATE.FAILED:
    case CHECKOUT_STATE.EXPIRED:
    case CHECKOUT_STATE.COMPENSATING:
      return CAPACITY_PAYMENT_DISPOSITION.FAILED;
    default:
      // paymentOrderCreating, reconciliationRequired: an order may exist.
      return CAPACITY_PAYMENT_DISPOSITION.UNKNOWN;
  }
}

function requireField<T>(value: T | undefined, field: string): T {
  if (value === undefined || value === null || value === '') {
    throw new BookingError('CHECKOUT_STATE_INVALID', `Checkout attempt is missing ${field}`, 500, field, false);
  }
  return value;
}

let service: PlanCheckoutV2Service | undefined;

export function getPlanCheckoutV2Service(plans: PlanCheckoutDependencies['plans']): PlanCheckoutV2Service {
  service ??= new PlanCheckoutV2Service({
    plans,
    checkout: getPlanCheckoutRepository(),
    capacity: getCapacityReservationGateway(),
    generation: getVisitGenerationService(),
    razorpay: getRazorpayGateway,
    bookings: getBookingsRepository(),
    config: capacityV2Config,
    clock: () => new Date(),
  });
  return service;
}

export function setPlanCheckoutV2ServiceForTests(next: PlanCheckoutV2Service | undefined): void {
  service = next;
}
