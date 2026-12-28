import { MetricUnit, Metrics } from '@aws-lambda-powertools/metrics';
import { getConfig } from '@api-hub/observability';

/** V2 checkout metrics. Plan, attempt and payment ids stay in logs, never in dimensions. */
export const CHECKOUT_METRIC = {
  ATTEMPT_CREATED: 'PlanCheckoutAttemptCreated',
  CAPACITY_HELD: 'PlanCheckoutCapacityHeld',
  CAPACITY_REJECTED: 'PlanCheckoutCapacityRejected',
  CAPACITY_OUTCOME_UNKNOWN: 'PlanCheckoutCapacityOutcomeUnknown',
  HOLD_TOO_SHORT: 'PlanCheckoutHoldTooShort',
  ORDER_CREATED: 'PlanCheckoutPaymentOrderCreated',
  ORDER_REJECTED: 'PlanCheckoutPaymentOrderRejected',
  ORDER_OUTCOME_UNKNOWN: 'PlanCheckoutPaymentOrderOutcomeUnknown',
  ORDER_RECOVERED: 'PlanCheckoutPaymentOrderRecovered',
  PAYMENT_CAPTURED: 'PlanCheckoutPaymentCaptured',
  PAYMENT_SIGNATURE_INVALID: 'PlanCheckoutPaymentSignatureInvalid',
  PAYMENT_AMOUNT_MISMATCH: 'PlanCheckoutPaymentAmountMismatch',
  DUPLICATE_CAPTURE: 'PlanCheckoutDuplicateCapture',
  LATE_PAYMENT: 'PlanCheckoutLatePayment',
  REFUND_REQUESTED: 'PlanCheckoutRefundRequested',
  CAPACITY_CONFIRMED: 'PlanCheckoutCapacityConfirmed',
  VISITS_MATERIALIZED: 'PlanCheckoutVisitsMaterialized',
  PLAN_ACTIVATED: 'PlanCheckoutPlanActivated',
  ATTEMPT_EXPIRED: 'PlanCheckoutAttemptExpired',
  ATTEMPT_FAILED: 'PlanCheckoutAttemptFailed',
  RECOVERY_RUN: 'PlanCheckoutRecoveryRun',
  RECONCILIATION_REQUIRED: 'PlanCheckoutReconciliationRequired',
  WEBHOOK_RECEIVED: 'PlanPaymentWebhookReceived',
  WEBHOOK_DUPLICATE: 'PlanPaymentWebhookDuplicate',
  WEBHOOK_REJECTED: 'PlanPaymentWebhookRejected',
  RENEWAL_CONFIRMED: 'PlanRenewalCycleConfirmed',
  RENEWAL_RELEASED: 'PlanRenewalCyclesReleased',
  RENEWAL_DUE: 'PlanRenewalDue',
  RENEWAL_LAPSED: 'PlanRenewalLapsed',
  RENEWAL_EXTENSION_BLOCKED: 'PlanRenewalExtensionBlocked',
  RENEWAL_ATTENTION: 'PlanRenewalNeedsAttention',
  UNPAID_VISIT_BLOCKED: 'PlanVisitEntitlementUnpaidBlocked',
  CREW_CONFLICT: 'PlanVisitCrewAssignmentConflict',
  STAFF_AUTHORIZATION_DENIED: 'StaffVisitAuthorizationDenied',
  MEMBERSHIP_RESOLUTION_FAILED: 'StaffVisitMembershipResolutionFailed',
  ALLOCATION_TRANSFER_REQUESTED: 'VisitAllocationTransferRequested',
  ALLOCATION_TRANSFER_COMPLETED: 'VisitAllocationTransferCompleted',
  ALLOCATION_TRANSFER_FAILED: 'VisitAllocationTransferFailed',
  ALLOCATION_TRANSFER_COMPENSATED: 'VisitAllocationTransferCompensated',
  ALLOCATION_TRANSFER_RECONCILIATION_REQUIRED: 'VisitAllocationTransferReconciliationRequired',
  SCHEDULES_DUE: 'PlanScheduleGenerationDue',
  SCHEDULES_DISPATCHED: 'PlanScheduleGenerationDispatched',
  VISITS_GENERATED: 'PlanVisitsGenerated',
  VISITS_GENERATED_LATE: 'PlanVisitsGeneratedLate',
  GENERATION_DUPLICATE_PREVENTED: 'PlanVisitGenerationDuplicatePrevented',
  GENERATION_FAILED: 'PlanVisitGenerationFailed',
  GENERATION_LAG_MINUTES: 'PlanVisitGenerationLagMinutes',
  RECONCILIATION_REPAIRS: 'PlanVisitReconciliationRepairs',
  PLAN_EXCEPTION_OPENED: 'PlanExceptionOpened',
  PLAN_CANCELLED: 'PlanCancelled',
  PLAN_SCHEDULE_CHANGED: 'PlanScheduleChanged',
} as const;
export type CheckoutMetricName = (typeof CHECKOUT_METRIC)[keyof typeof CHECKOUT_METRIC];

export interface CheckoutMetricSink {
  record(name: CheckoutMetricName, value: number): void;
}

class PowertoolsSink implements CheckoutMetricSink {
  record(name: CheckoutMetricName, value: number): void {
    try {
      const config = getConfig();
      const metrics = new Metrics({ namespace: config.metricsNamespace, serviceName: config.serviceName || 'booking-service' });
      metrics.addMetric(name, MetricUnit.Count, value);
      metrics.publishStoredMetrics();
    } catch {
      // Metrics never fail checkout.
    }
  }
}

const silentSink: CheckoutMetricSink = { record: () => undefined };

let sink: CheckoutMetricSink =
  process.env.JEST_WORKER_ID !== undefined || process.env.NODE_ENV === 'test' ? silentSink : new PowertoolsSink();

export function setCheckoutMetricSink(next: CheckoutMetricSink | undefined): void {
  sink = next ?? silentSink;
}

export function recordCheckoutMetric(name: CheckoutMetricName, value = 1): void {
  sink.record(name, value);
}
