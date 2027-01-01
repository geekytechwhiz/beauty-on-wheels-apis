import {
  BookingConfirmedEvent,
  BOOKING_CONFIRMED_EVENT_TYPE,
  BOOKING_CONFIRMED_EVENT_VERSION,
  configureEventPlatform,
  CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE,
  CUSTOMER_PLAN_ACTIVATED_EVENT_VERSION,
  CustomerPlanActivatedEvent,
  CUSTOMER_PLAN_CANCELLED_EVENT_TYPE,
  CUSTOMER_PLAN_CANCELLED_EVENT_VERSION,
  CustomerPlanCancelledEvent,
  CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_TYPE,
  CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_VERSION,
  CustomerPlanScheduleChangedEvent,
  EventBridgeAdapter,
  PACKAGE_VISIT_COMPLETED_EVENT_TYPE,
  PACKAGE_VISIT_COMPLETED_EVENT_VERSION,
  PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_TYPE,
  PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_VERSION,
  PackageVisitCompletedEvent,
  PackageVisitCompletionReviewedEvent,
  CUSTOMER_PLAN_BILLING_EVENT_VERSION,
  CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWED_EVENT_TYPE,
  CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE,
  CustomerPlanPaymentFailedEvent,
  CustomerPlanRenewalDueEvent,
  CustomerPlanRenewedEvent,
  CustomerPlanSwitchPaymentDueEvent,
  PACKAGE_VISIT_CANCELLED_EVENT_TYPE,
  PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE,
  PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE,
  PACKAGE_VISIT_STARTED_EVENT_TYPE,
  PackageVisitCancelledEvent,
  PackageVisitCrewAssignmentChangedEvent,
  PackageVisitRescheduledEvent,
  PackageVisitStartedEvent,
  VISIT_ISSUE_REPORTED_EVENT_TYPE,
  VISIT_ISSUE_UPDATED_EVENT_TYPE,
  VISIT_LIFECYCLE_EVENT_VERSION,
  VisitIssueReportedEvent,
  VisitIssueUpdatedEvent,
} from '@api-hub/event-platform';

import { env } from '../configs/env.config';

let configured = false;

export function ensureBookingEventPlatform(): void {
  if (configured) return;
  const eventBusName = env.EVENT_BUS_NAME.trim();
  if (!eventBusName) throw new Error('EVENT_BUS_NAME is required to publish booking events');
  configureEventPlatform({
    publishers: {
      eventbridge: new EventBridgeAdapter({ eventBusName, source: 'booking-service' }),
    },
    payloadSchemas: {
      [BOOKING_CONFIRMED_EVENT_TYPE]: {
        [BOOKING_CONFIRMED_EVENT_VERSION]: BookingConfirmedEvent,
      },
      [CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE]: {
        [CUSTOMER_PLAN_ACTIVATED_EVENT_VERSION]: CustomerPlanActivatedEvent,
      },
      [CUSTOMER_PLAN_CANCELLED_EVENT_TYPE]: {
        [CUSTOMER_PLAN_CANCELLED_EVENT_VERSION]: CustomerPlanCancelledEvent,
      },
      [CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_TYPE]: {
        [CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_VERSION]: CustomerPlanScheduleChangedEvent,
      },
      [PACKAGE_VISIT_COMPLETED_EVENT_TYPE]: {
        [PACKAGE_VISIT_COMPLETED_EVENT_VERSION]: PackageVisitCompletedEvent,
      },
      [PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_TYPE]: {
        [PACKAGE_VISIT_COMPLETION_REVIEWED_EVENT_VERSION]: PackageVisitCompletionReviewedEvent,
      },
      [PACKAGE_VISIT_STARTED_EVENT_TYPE]: { [VISIT_LIFECYCLE_EVENT_VERSION]: PackageVisitStartedEvent },
      [PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE]: { [VISIT_LIFECYCLE_EVENT_VERSION]: PackageVisitRescheduledEvent },
      [PACKAGE_VISIT_CANCELLED_EVENT_TYPE]: { [VISIT_LIFECYCLE_EVENT_VERSION]: PackageVisitCancelledEvent },
      [PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE]: { [VISIT_LIFECYCLE_EVENT_VERSION]: PackageVisitCrewAssignmentChangedEvent },
      [VISIT_ISSUE_REPORTED_EVENT_TYPE]: { [VISIT_LIFECYCLE_EVENT_VERSION]: VisitIssueReportedEvent },
      [VISIT_ISSUE_UPDATED_EVENT_TYPE]: { [VISIT_LIFECYCLE_EVENT_VERSION]: VisitIssueUpdatedEvent },
      [CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE]: { [CUSTOMER_PLAN_BILLING_EVENT_VERSION]: CustomerPlanRenewalDueEvent },
      [CUSTOMER_PLAN_RENEWED_EVENT_TYPE]: { [CUSTOMER_PLAN_BILLING_EVENT_VERSION]: CustomerPlanRenewedEvent },
      [CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE]: { [CUSTOMER_PLAN_BILLING_EVENT_VERSION]: CustomerPlanSwitchPaymentDueEvent },
      [CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE]: { [CUSTOMER_PLAN_BILLING_EVENT_VERSION]: CustomerPlanPaymentFailedEvent },
    },
  });
  configured = true;
}
