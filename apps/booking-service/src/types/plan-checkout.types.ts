import type {
  CustomerPlanActivatedPayload,
  CustomerPlanCancelledPayload,
  CustomerPlanScheduleChangedPayload,
} from '@api-hub/event-platform';

/**
 * V2 checkout attempt lifecycle, persisted on the plan payment record
 * (paymentId = checkoutAttemptId = Availability paymentAttemptId).
 */
export const CHECKOUT_STATE = {
  CREATED: 'created',
  ALLOCATION_PREPARING: 'allocationPreparing',
  CAPACITY_HOLDING: 'capacityHolding',
  CAPACITY_HELD: 'capacityHeld',
  PAYMENT_ORDER_CREATING: 'paymentOrderCreating',
  PAYMENT_PENDING: 'paymentPending',
  PAYMENT_CAPTURED: 'paymentCaptured',
  CAPACITY_CONFIRMING: 'capacityConfirming',
  VISITS_MATERIALIZING: 'visitsMaterializing',
  COMPLETED: 'completed',
  COMPENSATING: 'compensating',
  FAILED: 'failed',
  EXPIRED: 'expired',
  RECONCILIATION_REQUIRED: 'reconciliationRequired',
  LATE_PAYMENT_RECOVERY: 'latePaymentRecovery',
} as const;
export type CheckoutState = (typeof CHECKOUT_STATE)[keyof typeof CHECKOUT_STATE];

/** States after which money has been captured; Booking must finish fulfilment or recover. */
export const CAPTURED_CHECKOUT_STATES: ReadonlySet<CheckoutState> = new Set([
  CHECKOUT_STATE.PAYMENT_CAPTURED,
  CHECKOUT_STATE.CAPACITY_CONFIRMING,
  CHECKOUT_STATE.VISITS_MATERIALIZING,
  CHECKOUT_STATE.COMPLETED,
  CHECKOUT_STATE.LATE_PAYMENT_RECOVERY,
]);

/** States the recovery worker drives forward (the CHECKOUT_DUE index is sparse on these). */
export const RECOVERABLE_CHECKOUT_STATES: ReadonlySet<CheckoutState> = new Set([
  CHECKOUT_STATE.CREATED,
  CHECKOUT_STATE.ALLOCATION_PREPARING,
  CHECKOUT_STATE.CAPACITY_HOLDING,
  CHECKOUT_STATE.CAPACITY_HELD,
  CHECKOUT_STATE.PAYMENT_ORDER_CREATING,
  CHECKOUT_STATE.PAYMENT_PENDING,
  CHECKOUT_STATE.PAYMENT_CAPTURED,
  CHECKOUT_STATE.CAPACITY_CONFIRMING,
  CHECKOUT_STATE.VISITS_MATERIALIZING,
  CHECKOUT_STATE.COMPENSATING,
]);

/** Whether a V2 visit may be delivered. Renewal-reserved visits are capacity, not entitlement. */
export const VISIT_ENTITLEMENT_STATUS = {
  PAID: 'paid',
  RENEWAL_RESERVED: 'renewalReserved',
  RELEASED: 'released',
} as const;
export type VisitEntitlementStatus = (typeof VISIT_ENTITLEMENT_STATUS)[keyof typeof VISIT_ENTITLEMENT_STATUS];

export const PAYMENT_EXCEPTION_KIND = {
  /** A second capture for an attempt or plan that is already paid. */
  DUPLICATE_CAPTURE: 'duplicateCapture',
  /** Capture after the hold was released and capacity could not be re-secured. */
  LATE_PAYMENT: 'latePayment',
  /** Provider amount or currency differs from the attempt. */
  AMOUNT_MISMATCH: 'amountMismatch',
} as const;
export type PaymentExceptionKind = (typeof PAYMENT_EXCEPTION_KIND)[keyof typeof PAYMENT_EXCEPTION_KIND];

export const PAYMENT_EXCEPTION_STATUS = {
  OPEN: 'open',
  REFUND_REQUESTED: 'refundRequested',
  REFUNDED: 'refunded',
  RESOLVED: 'resolved',
} as const;
export type PaymentExceptionStatus = (typeof PAYMENT_EXCEPTION_STATUS)[keyof typeof PAYMENT_EXCEPTION_STATUS];

export const MATERIALIZATION_STATUS = {
  IN_PROGRESS: 'inProgress',
  COMPLETED: 'completed',
} as const;
export type MaterializationStatus = (typeof MATERIALIZATION_STATUS)[keyof typeof MATERIALIZATION_STATUS];

/** Where a capture was observed. Every source converges on the same processor. */
export const PAYMENT_CAPTURE_SOURCE = {
  CLIENT_CONFIRM: 'clientConfirm',
  WEBHOOK: 'webhook',
  SANDBOX: 'sandbox',
  RECOVERY: 'recovery',
} as const;
export type PaymentCaptureSource = (typeof PAYMENT_CAPTURE_SOURCE)[keyof typeof PAYMENT_CAPTURE_SOURCE];

/** First provider payment credited to an attempt. PK PROVIDER_PAYMENT#{provider}#{providerPaymentId}. */
export interface ProviderPaymentClaimRecord {
  provider: string;
  providerPaymentId: string;
  planId: string;
  paymentId: string;
  claimedAt: string;
}

/** Webhook deduplication. PK PAYMENT_WEBHOOK#{provider}#{eventId}. */
export interface PaymentWebhookReceiptRecord {
  provider: string;
  eventId: string;
  eventType: string;
  providerPaymentId?: string;
  providerOrderId?: string;
  receivedAt: string;
}

/**
 * Money Booking cannot apply to a plan automatically. Ops review queue on GSI2
 * PAYMENT_EXCEPTION#{status}. Refunds run only under an approved policy.
 */
export interface PaymentExceptionRecord {
  exceptionId: string;
  planId: string;
  paymentId: string;
  customerId: string;
  kind: PaymentExceptionKind;
  status: PaymentExceptionStatus;
  provider: string;
  providerPaymentId: string;
  providerOrderId?: string;
  amountMinor: number;
  currency: string;
  /** Policy in force when the exception was opened. */
  policy: string;
  refundId?: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/** One per (plan, manifest). Proves every manifest line has a visit row. */
export interface VisitMaterializationJobRecord {
  planId: string;
  manifestId: string;
  reservationId: string;
  checkoutAttemptId: string;
  expectedVisits: number;
  writtenVisits: number;
  status: MaterializationStatus;
  createdAt: string;
  updatedAt: string;
}

/** Written with the change it announces. PK CUSTOMER_PLAN#{planId}  SK OUTBOX#{name}. */
export type CustomerPlanChangeOutboxRecord = {
  entityType: 'CustomerPlanChangeOutbox';
  eventId: string;
  idempotencyKey: string;
  correlationId: string;
} & (
  | { change: 'cancelled'; payload: CustomerPlanCancelledPayload }
  | { change: 'scheduleChanged'; payload: CustomerPlanScheduleChangedPayload }
);

export interface CustomerPlanActivationOutboxRecord {
  entityType: 'CustomerPlanActivationOutbox';
  eventId: string;
  idempotencyKey: string;
  correlationId: string;
  payload: CustomerPlanActivatedPayload;
}
