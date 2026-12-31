import {
  CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE,
  CAPACITY_PROPOSAL_EVENT_VERSION,
  CAPACITY_PROPOSAL_SENT_EVENT_TYPE,
  CapacityProposalClosedEvent,
  CapacityProposalSentEvent,
  configureEventPlatform,
  EventBridgeAdapter,
  VendorApprovedEvent,
  VendorEmailVerificationRequestedEvent,
  VendorEmailVerifiedEvent,
  VendorOnboardingSubmittedEvent,
  VendorRejectedEvent,
  VendorSuspendedEvent,
  VENDOR_APPROVED_EVENT_TYPE,
  VENDOR_EMAIL_VERIFICATION_EVENT_TYPE,
  VENDOR_EMAIL_VERIFICATION_EVENT_VERSION,
  VENDOR_EMAIL_VERIFIED_EVENT_TYPE,
  VENDOR_EMAIL_VERIFIED_EVENT_VERSION,
  VENDOR_LIFECYCLE_EVENT_VERSION,
  VENDOR_ONBOARDING_EVENT_TYPE,
  VENDOR_ONBOARDING_EVENT_VERSION,
  VENDOR_REJECTED_EVENT_TYPE,
  VENDOR_SUSPENDED_EVENT_TYPE,
  BookingReadinessFactUpdatedEvent,
  BOOKING_READINESS_FACT_EVENT_TYPE,
  BOOKING_READINESS_FACT_EVENT_VERSION,
  VendorAccountProvisioningRequestedEvent,
  VENDOR_ACCOUNT_PROVISIONING_REQUESTED_EVENT_TYPE,
  VENDOR_ACCOUNT_PROVISIONING_EVENT_VERSION,
  StaffAccountProvisioningRequestedEvent,
  STAFF_ACCOUNT_PROVISIONING_REQUESTED_EVENT_TYPE,
  STAFF_ACCOUNT_PROVISIONING_EVENT_VERSION,
  VENDOR_COMMITMENT_EVENTS,
  VENDOR_COMMITMENT_EVENT_VERSION,
} from '@api-hub/event-platform';

import { env } from '../configs/env.config';

let configured = false;

export function ensureVendorEventPlatform(): void {
  if (configured) {
    return;
  }

  const eventBusName = env.EVENT_BUS_NAME.trim();
  if (!eventBusName) {
    throw new Error('EVENT_BUS_NAME is required to publish vendor events');
  }

  configureEventPlatform({
    publishers: {
      eventbridge: new EventBridgeAdapter({
        eventBusName,
        source: 'vendor-service',
      }),
    },
    payloadSchemas: {
      [VENDOR_ONBOARDING_EVENT_TYPE]: {
        [VENDOR_ONBOARDING_EVENT_VERSION]: VendorOnboardingSubmittedEvent,
      },
      [VENDOR_EMAIL_VERIFICATION_EVENT_TYPE]: {
        [VENDOR_EMAIL_VERIFICATION_EVENT_VERSION]:
          VendorEmailVerificationRequestedEvent,
      },
      [VENDOR_EMAIL_VERIFIED_EVENT_TYPE]: {
        [VENDOR_EMAIL_VERIFIED_EVENT_VERSION]: VendorEmailVerifiedEvent,
      },
      [VENDOR_APPROVED_EVENT_TYPE]: {
        [VENDOR_LIFECYCLE_EVENT_VERSION]: VendorApprovedEvent,
      },
      [VENDOR_REJECTED_EVENT_TYPE]: {
        [VENDOR_LIFECYCLE_EVENT_VERSION]: VendorRejectedEvent,
      },
      [VENDOR_SUSPENDED_EVENT_TYPE]: {
        [VENDOR_LIFECYCLE_EVENT_VERSION]: VendorSuspendedEvent,
      },
      [BOOKING_READINESS_FACT_EVENT_TYPE]: {
        [BOOKING_READINESS_FACT_EVENT_VERSION]: BookingReadinessFactUpdatedEvent,
      },
      [VENDOR_ACCOUNT_PROVISIONING_REQUESTED_EVENT_TYPE]: {
        [VENDOR_ACCOUNT_PROVISIONING_EVENT_VERSION]: VendorAccountProvisioningRequestedEvent,
      },
      [STAFF_ACCOUNT_PROVISIONING_REQUESTED_EVENT_TYPE]: {
        [STAFF_ACCOUNT_PROVISIONING_EVENT_VERSION]: StaffAccountProvisioningRequestedEvent,
      },
      [CAPACITY_PROPOSAL_SENT_EVENT_TYPE]: { [CAPACITY_PROPOSAL_EVENT_VERSION]: CapacityProposalSentEvent },
      [CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE]: { [CAPACITY_PROPOSAL_EVENT_VERSION]: CapacityProposalClosedEvent },
      ...Object.fromEntries(
        Object.entries(VENDOR_COMMITMENT_EVENTS).map(([eventType, definition]) => [
          eventType,
          { [VENDOR_COMMITMENT_EVENT_VERSION]: definition },
        ]),
      ),
    },
  });

  configured = true;
}

export function resetVendorEventPlatformForTests(): void {
  configured = false;
}
