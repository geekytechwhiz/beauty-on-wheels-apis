// libs/event-platform/src/index.ts

export { 
  onEvent,
  type CreateEventHandlerOptions,
  type OnEventOptions,
} from './lib/create-event-handler';
export {
  createSqsEventHandler,
  onQueue,
  type CreateSqsEventHandlerOptions,
  type OnQueueOptions,
} from './lib/create-sqs-event-handler';
export {
  correlationHintFromEventBridge,
} from './lib/event-bridge-per-message-context';
   
export { 
  createDynamoStreamHandler, 
} from './lib/create-dynamo-stream-handler';
export { onDynamoEvent } from './lib/on-dynamo-event';
export { StreamRecordFilteredError } from './dynamo-stream/stream-record-filtered.error';
export {
  createDynamoStreamMapRawToBaseEvent,
  type DynamoStreamRoute,
} from './dynamo-stream/map-dynamo-stream-record';
export {
  normalizeDynamoStreamRecord,
  isDynamoDbStreamRecord,
} from './dynamo-stream/normalize-dynamo-stream-record';
export type { NormalizedDynamoStreamEvent } from './dynamo-stream/normalized-dynamo-stream-event';
export { 
  unwrapSnsNotificationPayload,
} from './sdk/consumer/transport-normalize';
export type { EventConsumerDeps, RetryOptions, RetryContext, RetryOnBeforeRetryInfo, RetryLogger, RetryBackoffStrategy, RetryJitter } from "./typings/consumer.types";
export type { EventPublisherDeps,   VersionCheckConfig, VersionCompatibilityStrategy } from "./typings/publisher.types";
export type { HandleOptions, HandleResult } from "./typings/publisher.types";


export type { BaseEvent, EventEnvelope, EventMeta } from './typings/base-event.types';
export type { IdempotencyStore } from './core/idempotency/store-idempotency.strategy';
export { DynamoDbIdempotencyStore } from './infra/dynamodb-idempotency-store';
export { recommendedSqsRedriveMaxReceiveCount } from './infra/recommended-sqs-redrive-max-receive-count';
export { 
  createDefaultSqsDlqStrategy,
  type SqsRedrivePolicyFragment,
  type ValidateConsumerDlqConfigOptions,
} from './infra/dlq-integration'; 
 
export type {
  FifoBatchTailDeferredContext,
  EventTracingHooks,
} from './core/tracing/event-tracing-hooks';
export { fireFifoBatchTailDeferred } from './core/tracing/event-tracing-hooks';
 
export type {
  DecideDeliveryDisposition,
  DeliveryDecision,
  EvaluateDeliveryPolicyParams,
  ResolveDeliveryDecisionParams,
  TransportMode,
} from './core/dlq/delivery-decision';
export type { IdempotencyStrategy } from './core/idempotency/idempotency-strategy';
export { IdempotencyState, idempotencyBeforeResultToState } from './core/idempotency/idempotency-state';
export { createSnsPublishEvent } from './sdk/publisher/create-sns-publish-event';
export type { EventSchemaMeta } from './core/schema/define-event';
export { defineEvent } from './core/schema/define-event';
export { publishEvent } from './dx/publish-event';
export { EventBridgeAdapter } from './adapters/eventbridge/eventbridge-adapter';
export { SqsAdapter } from './adapters/sqs/sqs-adapter';
export type { SqsAdapterConfig } from './adapters/sqs/sqs-adapter-config';
export { EventPublisher } from './sdk/publisher/event-publisher';
export {
  configureEventPlatform,
  type ConfigureEventPlatformOptions,
} from './dx/configure-event-pladtform';
export type { PublishRoutingConfig, PublishPlan } from './publishing/routing';
 
 
 
export { classifyFailure, isNonRetryableFailure } from './reliability/failure-classifier';
export {
  RetryableError,
  NonRetryableError,
  SchemaError,
  DependencyError,
} from './reliability/errors';
export {
  registerEventDefinition,
  getRegisteredEventDefinition,
  listRegisteredEventDefinitions,
  type RegisteredEventDefinition,
  type EventClassification,
} from './governance/event-registry';
export { enforceRegisteredEventCompatibility } from './governance/schema-compatibility';
export type { ReplayMetadata } from './governance/replay-metadata';

export type { RealtimeConsumerConfig } from './core/realtime/interfaces/realtime-config.interface';
export type { RealtimePublisher } from './core/realtime/interfaces/realtime-publisher.interface';
export type { RecipientResolver } from './core/realtime/interfaces/recipient-resolver.interface';
export type { EventTransformer } from './core/realtime/interfaces/event-transformer.interface';
export type { RealtimeMessage } from './core/realtime/types/realtime-message.type';
export type { RealtimeRecipient } from './core/realtime/types/realtime-recipient.type';
export type { RealtimeAggregateMessage } from './core/realtime/types/realtime-aggregate-message.type';
export {
  RealtimeAggregateEventSchema,
  RealtimeAggregatePayloadSchema,
  REALTIME_AGGREGATE_EVENT_TYPE,
} from './core/realtime/schemas/realtime-aggregate.event';
export { RealtimeEventService } from './core/realtime/services/realtime-event.service'; 
export type { SocketService, SocketPublishContext } from './core/realtime/interfaces/socket-service.interface';
export type { ConnectionResolver } from './core/realtime/interfaces/connection-resolver.interface';
export { buildSocketDestinationKey, type SocketDestinationInput } from './core/realtime/utils/build-socket-destination-key';
export { deriveSocketDestinations } from './core/realtime/utils/derive-socket-destinations';
export {
  deriveConnectDestinations,
  parseCommaSeparatedList,
} from './core/realtime/utils/derive-connect-destinations';
export type { ConnectionStore } from './core/realtime/interfaces/connection-store.interface';
export {
  DynamoDbConnectionStore,
  createDynamoDbConnectionStore,
  type DynamoDbConnectionStoreOptions,
} from './core/realtime/infra/dynamodb-connection-store';
export { connectionPk, connectionSk } from './core/realtime/infra/connection-keys';
export { DynamoDbConnectionResolver } from './core/realtime/services/dynamodb-connection-resolver.service';
export {
  resolveConnectionStore,
  resetConnectionStoreCache,
} from './core/realtime/services/resolve-connection-store';
export {
  ApiGatewaySocketService,
  type ApiGatewaySocketServiceOptions,
} from './core/realtime/services/api-gateway-socket.service';
export { SocketRealtimePublisher } from './core/realtime/publishers/socket-realtime-publisher.service';
export {
  resolveConnectionResolver,
  resetConnectionResolverCache,
} from './core/realtime/services/resolve-connection-resolver';
export {
  createWebSocketConnectHandler,
  createWebSocketDisconnectHandler,
  websocketConnectHandler,
  websocketConnectMain,
  websocketDisconnectHandler,
  websocketDisconnectMain,
  type WebSocketConnectHandlerOptions,
  type WebSocketConnectContextInput,
  type WebSocketDisconnectHandlerOptions,
} from './handlers/websocket-connection.handler';
export {
  resolveSocketService,
  resetSocketServiceCache,
  isRealtimeSocketEnabled,
} from './core/realtime/services/resolve-socket-service';
export {
  resolveSocketRealtimePublisher,
  resetSocketRealtimePublisherCache,
} from './core/realtime/services/resolve-socket-realtime-publisher';
export { RealtimeAggregationService } from './core/realtime/services/realtime-aggregation.service';
export {
  RealtimeAggregationPublisher,
  createRealtimeAggregationPublisher,
  type RealtimeAggregationPublisherOptions,
} from './core/realtime/publishers/realtime-aggregation.publisher';
export {
  createRealtimeAggregationConsumer,
  createDefaultRealtimeAggregationConsumer,
  createDefaultRealtimeAggregationConsumerOptions,
  type CreateRealtimeAggregationConsumerOptions,
} from './core/realtime/consumers/realtime-aggregation.consumer';
export {
  handler as realtimeAggregationSqsHandler,
  main as realtimeAggregationSqsMain,
} from './handlers/realtime-aggregation-sqs.handler';
export {
  ALERT_EVENT_OPERATIONS,
  ALERT_REALTIME_EVENTS,
  ALERT_REALTIME_EVENT_VERSION,
} from './core/contracts/alert.events';
export { TASK_EVENT_OPERATIONS } from './core/contracts/task.events';
export {
  VendorOnboardingSubmittedEvent,
  VendorOnboardingSubmittedPayloadSchema,
  VENDOR_ONBOARDING_EVENT_TYPE,
  VENDOR_ONBOARDING_EVENT_VERSION,
  VENDOR_ONBOARDING_EVENT_SOURCE,
  VENDOR_ONBOARDING_EVENT_OPERATIONS,
  vendorOnboardingSubmittedIdempotencyKey,
  type VendorOnboardingSubmittedPayload,
} from './core/contracts/vendor-onboarding.events';
export {
  VendorDiscoveryChangedEvent,
  VendorDiscoveryChangedPayloadSchema,
  VENDOR_DISCOVERY_CHANGED_EVENT_TYPE,
  VENDOR_DISCOVERY_CHANGED_EVENT_VERSION,
  VENDOR_DISCOVERY_CHANGED_EVENT_SOURCE,
  VENDOR_DISCOVERY_CHANGED_EVENT_OPERATIONS,
  VENDOR_DISCOVERY_SUBJECTS,
  vendorDiscoveryChangedIdempotencyKey,
  type VendorDiscoveryChangedPayload,
  type VendorDiscoverySubject,
} from './core/contracts/vendor-discovery.events';
export {
  VendorApprovedEvent,
  VendorRejectedEvent,
  VendorSuspendedEvent,
  VendorLifecyclePayloadSchema,
  VENDOR_APPROVED_EVENT_TYPE,
  VENDOR_REJECTED_EVENT_TYPE,
  VENDOR_SUSPENDED_EVENT_TYPE,
  VENDOR_LIFECYCLE_EVENT_VERSION,
  VENDOR_LIFECYCLE_EVENT_SOURCE,
  VENDOR_LIFECYCLE_EVENT_OPERATIONS,
  vendorLifecycleIdempotencyKey,
  type VendorLifecycleEventType,
  type VendorLifecyclePayload,
} from './core/contracts/vendor-lifecycle.events';
export {
  VendorCommitmentActivatedEvent,
  VendorCommitmentUpdatedEvent,
  VendorCommitmentCancelledEvent,
  VendorCommitmentSupplySchema,
  VendorCommitmentEventPayloadSchema,
  VENDOR_COMMITMENT_EVENTS,
  VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE,
  VENDOR_COMMITMENT_UPDATED_EVENT_TYPE,
  VENDOR_COMMITMENT_CANCELLED_EVENT_TYPE,
  VENDOR_COMMITMENT_EVENT_VERSION,
  VENDOR_COMMITMENT_EVENT_SOURCE,
  vendorCommitmentIdempotencyKey,
  CommitmentWorkforceSchema,
  MAX_WORKFORCE_MEMBERS,
  OPEN_ENDED_SUPPLY_DATE,
  WORKFORCE_BASED_CAPACITY,
  type CommitmentWorkforce,
  type VendorCommitmentEventType,
  type VendorCommitmentSupply,
  type VendorCommitmentEventPayload,
} from './core/contracts/vendor-capacity-commitment.events';
export {
  CapacityShortfallDetectedEvent,
  CapacityShortfallDetectedPayloadSchema,
  CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE,
  CAPACITY_SHORTFALL_EVENT_SOURCE,
  CAPACITY_SHORTFALL_EVENT_VERSION,
  capacityShortfallIdempotencyKey,
  type CapacityShortfallDetectedPayload,
} from './core/contracts/capacity-shortfall.events';
export {
  civilDateInTimezone,
  clockMinutes,
  elapsedZonedMinutes,
  formatClockMinutes,
  intersectSegments,
  isSupportedTimezone as isSupportedCommitmentTimezone,
  productiveCrewDayMinutes,
  productiveSegments,
  resolveCrewDaySchedules,
  resolveWorkforceLanes,
  weekdayOfCivilDate,
  zonedTimeToUtcMs,
  type CommitmentWeekday,
  type CrewScheduleTerms,
  type MinuteInterval,
  type ResolvedCrewDaySchedule,
  type WorkforceLane,
} from './core/contracts/vendor-capacity-commitment.schedule';
export {
  VendorEmailVerificationRequestedEvent,
  VendorEmailVerificationRequestedPayloadSchema,
  VENDOR_EMAIL_VERIFICATION_EVENT_TYPE,
  VENDOR_EMAIL_VERIFICATION_EVENT_VERSION,
  VENDOR_EMAIL_VERIFICATION_EVENT_SOURCE,
  VENDOR_EMAIL_VERIFICATION_EVENT_OPERATIONS,
  vendorEmailVerificationRequestedIdempotencyKey,
  type VendorEmailVerificationRequestedPayload,
} from './core/contracts/vendor-email-verification.events';
export {
  VendorEmailVerifiedEvent,
  VendorEmailVerifiedPayloadSchema,
  VENDOR_EMAIL_VERIFIED_EVENT_TYPE,
  VENDOR_EMAIL_VERIFIED_EVENT_VERSION,
  VENDOR_EMAIL_VERIFIED_EVENT_SOURCE,
  vendorEmailVerifiedIdempotencyKey,
  type VendorEmailVerifiedPayload,
} from './core/contracts/vendor-email-verification.events';
export {
  VendorAccountProvisioningRequestedEvent, VendorAccountProvisionedEvent,
  VendorAccountProvisioningRequestedPayloadSchema, VendorAccountProvisionedPayloadSchema,
  VENDOR_ACCOUNT_PROVISIONING_REQUESTED_EVENT_TYPE, VENDOR_ACCOUNT_PROVISIONED_EVENT_TYPE,
  VENDOR_ACCOUNT_PROVISIONING_EVENT_VERSION, VENDOR_ACCOUNT_PROVISIONING_EVENT_SOURCE,
  vendorAccountProvisioningIdempotencyKey, vendorAccountProvisionedIdempotencyKey,
  type VendorAccountProvisioningRequestedPayload, type VendorAccountProvisionedPayload,
} from './core/contracts/vendor-account-provisioning.events';
export {
  StaffAccountProvisioningRequestedEvent, StaffAccountProvisionedEvent,
  StaffAccountProvisioningRequestedPayloadSchema, StaffAccountProvisionedPayloadSchema,
  STAFF_ACCOUNT_PROVISIONING_REQUESTED_EVENT_TYPE, STAFF_ACCOUNT_PROVISIONED_EVENT_TYPE, STAFF_ACCOUNT_PROVISIONING_EVENT_VERSION,
  staffAccountProvisioningIdempotencyKey, staffAccountProvisionedIdempotencyKey,
  type StaffAccountProvisioningRequestedPayload, type StaffAccountProvisionedPayload,
} from './core/contracts/staff-account-provisioning.events';
export {
  EmailNotificationRequestedEvent,
  EmailNotificationRequestedPayloadSchema,
  EMAIL_NOTIFICATION_EVENT_TYPE,
  EMAIL_NOTIFICATION_EVENT_VERSION,
  EMAIL_NOTIFICATION_EVENT_SOURCE,
  EMAIL_NOTIFICATION_EVENT_OPERATIONS,
  EMAIL_NOTIFICATION_CHANNEL,
  emailNotificationIdempotencyKey,
  createEmailNotificationEvent,
  type EmailNotificationRequestedPayload,
  type CreateEmailNotificationEventInput,
} from './core/contracts/email-notification.events';
export {
  BookingConfirmedEvent,
  BookingConfirmedPayloadSchema,
  BOOKING_CONFIRMED_EVENT_TYPE,
  BOOKING_CONFIRMED_EVENT_VERSION,
  BOOKING_CONFIRMED_EVENT_SOURCE,
  BOOKING_EVENT_OPERATIONS,
  bookingConfirmedIdempotencyKey,
  type BookingConfirmedPayload,
} from './core/contracts/booking.events';
export {
  CustomerPlanActivatedEvent,
  CustomerPlanActivatedPayloadSchema,
  CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE,
  CUSTOMER_PLAN_ACTIVATED_EVENT_VERSION,
  CUSTOMER_PLAN_ACTIVATED_EVENT_SOURCE,
  customerPlanActivatedIdempotencyKey,
  type CustomerPlanActivatedPayload,
  CUSTOMER_PLAN_CANCELLED_EVENT_TYPE,
  CUSTOMER_PLAN_CANCELLED_EVENT_VERSION,
  CustomerPlanCancelledEvent,
  customerPlanCancelledIdempotencyKey,
  customerPlanScheduleChangedIdempotencyKey,
  CustomerPlanCancelledPayloadSchema,
  type CustomerPlanCancelledPayload,
  CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_TYPE,
  CUSTOMER_PLAN_SCHEDULE_CHANGED_EVENT_VERSION,
  CustomerPlanScheduleChangedEvent,
  CustomerPlanScheduleChangedPayloadSchema,
  type CustomerPlanScheduleChangedPayload,
} from './core/contracts/customer-plan.events';
export * from './core/contracts/capacity-reservation.contract';
export * from './core/contracts/package-availability.contract';
export * from './core/contracts/service-recurrence.contract';
export * from './core/contracts/capacity-scope-obligations.contract';
export {
  BookingReadinessOutboxRepository,
  publishAuthoritativeFact,
} from './booking-readiness/outbox';
export {
  BookingReadinessFactUpdatedEvent,
  BookingReadinessFactUpdatedPayloadSchema,
  BookingReadinessFactDetailSchema,
  VendorReadinessDetailSchema,
  ServiceReadinessDetailSchema,
  VisitScheduleReadinessDetailSchema,
  BOOKING_READINESS_FACT_EVENT_TYPE,
  BOOKING_READINESS_FACT_EVENT_VERSION,
  BOOKING_READINESS_FACT_EVENT_SOURCE,
  BOOKING_READINESS_FACT_SOURCES,
  BOOKING_READINESS_FACT_NAMES,
  BOOKING_READINESS_TRANSITIONS,
  bookingReadinessFactIdempotencyKey,
  planBookingReadinessFact,
  vendorReadinessTransition,
  countReadinessTransition,
  countTransitionFrom,
  readinessDetailFingerprint,
  type BookingReadinessFactPayload,
  type BookingReadinessFactSource,
  type BookingReadinessTransition,
  type VendorReadinessDetail,
  type ReadinessOutboxState,
} from './core/contracts/booking-readiness-fact.events';
export {
  VendorServiceChangedEvent,
  VendorServiceSnapshotSchema,
  VENDOR_SERVICE_EVENT_VERSION,
  VENDOR_SERVICE_EVENT_SOURCE,
  VENDOR_SERVICE_EVENT_TYPES,
  vendorServiceIdempotencyKey,
  type VendorServiceSnapshot,
} from './core/contracts/vendor-service.events';
export {
  IdentityRegisteredEvent,
  IdentityRegisteredPayloadSchema,
  UserProvisionedEvent,
  UserProvisionedPayloadSchema,
  IDENTITY_REGISTERED_EVENT_TYPE,
  USER_PROVISIONED_EVENT_TYPE,
  IDENTITY_USER_PROVISIONING_EVENT_VERSION,
  identityRegisteredIdempotencyKey,
  userProvisionedIdempotencyKey,
  type IdentityRegisteredPayload,
  type UserProvisionedPayload,
} from './core/contracts/identity-user-provisioning.events';
export {
  ServiceVisitCreatedEvent,
  ServiceVisitUpdatedEvent,
  ServiceVisitActivatedEvent,
  ServiceVisitPausedEvent,
  ServiceVisitArchivedEvent,
  ServiceVisitSnapshotSchema,
  ServiceVisitWindowSchema,
  SERVICE_VISIT_EVENTS,
  SERVICE_VISIT_EVENT_TYPES,
  SERVICE_VISIT_EVENT_VERSION,
  SERVICE_VISIT_EVENT_SOURCE,
  SERVICE_VISIT_EVENT_OPERATIONS,
  serviceVisitEventType,
  serviceVisitIdempotencyKey,
  type ServiceVisitSnapshot,
  type ServiceVisitEventType,
} from './core/contracts/service-visit.events';
export type { RealtimeSocketEnvelope } from './core/realtime/types/realtime-socket-envelope.type';
export * from './core/contracts/package-visit.events';
export * from './core/contracts/review.events';
export * from './core/contracts/visit-lifecycle.events';
export * from './core/contracts/customer-plan-billing.events';
export * from './core/contracts/capacity-proposal.events';
export * from './core/contracts/staff-availability.events';
