import type { DynamoDBStreamEvent } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import {
  BookingConfirmedEvent,
  CustomerPlanActivatedEvent,
  CustomerPlanCancelledEvent,
  CustomerPlanPaymentFailedEvent,
  CustomerPlanRenewalDueEvent,
  CustomerPlanRenewedEvent,
  CustomerPlanSwitchPaymentDueEvent,
  CustomerPlanScheduleChangedEvent,
  PackageVisitCancelledEvent,
  PackageVisitCompletedEvent,
  PackageVisitCompletionReviewedEvent,
  PackageVisitCrewAssignmentChangedEvent,
  PackageVisitRescheduledEvent,
  PackageVisitStartedEvent,
  VisitIssueReportedEvent,
  VisitIssueUpdatedEvent,
  publishEvent,
  type BookingConfirmedPayload,
} from '@api-hub/event-platform';

import type { PlanBillingOutboxItem } from '../domain/plan-billing-events';
import type { PackageVisitOutboxItem } from '../domain/visit-events';
import type { VisitIssueOutboxItem } from '../domain/visit-issue-events';
import type { CustomerPlanActivationOutboxRecord, CustomerPlanChangeOutboxRecord } from '../types/plan-checkout.types';

import { ensureBookingEventPlatform } from '../events/configure-booking-event-platform';

type ConfirmationOutboxRecord = {
  entityType: 'BookingConfirmationOutbox';
  eventId: string;
  idempotencyKey: string;
  correlationId: string;
  payload: BookingConfirmedPayload;
};

/**
 * Publishes atomic outbox inserts (booking confirmed, customer plan, package visit and visit issue changes). Throwing on failure lets
 * DynamoDB Streams retry; consumers deduplicate using the stable event key.
 */
export async function handleBookingConfirmedEvent(event: DynamoDBStreamEvent): Promise<void> {
  ensureBookingEventPlatform();
  for (const record of event.Records) {
    if (record.eventName !== 'INSERT' || !record.dynamodb?.NewImage) continue;
    const image = unmarshall(record.dynamodb.NewImage as any) as ConfirmationOutboxRecord | CustomerPlanActivationOutboxRecord | CustomerPlanChangeOutboxRecord | PackageVisitOutboxItem | PlanBillingOutboxItem | VisitIssueOutboxItem;
    if (image.entityType === 'CustomerPlanActivationOutbox') {
      await publishEvent(CustomerPlanActivatedEvent, image.payload, {
        eventId: image.eventId,
        idempotencyKey: image.idempotencyKey,
        meta: { correlationId: image.correlationId },
      });
      continue;
    }
    if (image.entityType === 'CustomerPlanChangeOutbox') {
      const options = { eventId: image.eventId, idempotencyKey: image.idempotencyKey, meta: { correlationId: image.correlationId } };
      if (image.change === 'cancelled') await publishEvent(CustomerPlanCancelledEvent, image.payload, options);
      else await publishEvent(CustomerPlanScheduleChangedEvent, image.payload, options);
      continue;
    }
    if (image.entityType === 'PackageVisitOutbox') {
      const options = { eventId: image.eventId, idempotencyKey: image.idempotencyKey, meta: { correlationId: image.correlationId } };
      await publishVisitChange(image, options);
      continue;
    }
    if (image.entityType === 'CustomerPlanBillingOutbox') {
      const options = { eventId: image.eventId, idempotencyKey: image.idempotencyKey, meta: { correlationId: image.correlationId } };
      if (image.change === 'renewalDue') await publishEvent(CustomerPlanRenewalDueEvent, image.payload, options);
      else if (image.change === 'renewed') await publishEvent(CustomerPlanRenewedEvent, image.payload, options);
      else if (image.change === 'switchPaymentDue') await publishEvent(CustomerPlanSwitchPaymentDueEvent, image.payload, options);
      else await publishEvent(CustomerPlanPaymentFailedEvent, image.payload, options);
      continue;
    }
    if (image.entityType === 'VisitIssueOutbox') {
      const options = { eventId: image.eventId, idempotencyKey: image.idempotencyKey, meta: { correlationId: image.correlationId } };
      if (image.change === 'reported') await publishEvent(VisitIssueReportedEvent, image.payload, options);
      else await publishEvent(VisitIssueUpdatedEvent, image.payload, options);
      continue;
    }
    if (image.entityType !== 'BookingConfirmationOutbox') continue;
    const outbox = image;
    await publishEvent(BookingConfirmedEvent, outbox.payload, {
      eventId: outbox.eventId,
      idempotencyKey: outbox.idempotencyKey,
      meta: { correlationId: outbox.correlationId },
    });
  }
}

async function publishVisitChange(
  image: PackageVisitOutboxItem,
  options: { eventId: string; idempotencyKey: string; meta: { correlationId: string } },
): Promise<void> {
  switch (image.change) {
    case 'completed':
      await publishEvent(PackageVisitCompletedEvent, image.payload, options);
      return;
    case 'completionReviewed':
      await publishEvent(PackageVisitCompletionReviewedEvent, image.payload, options);
      return;
    case 'started':
      await publishEvent(PackageVisitStartedEvent, image.payload, options);
      return;
    case 'rescheduled':
      await publishEvent(PackageVisitRescheduledEvent, image.payload, options);
      return;
    case 'cancelled':
      await publishEvent(PackageVisitCancelledEvent, image.payload, options);
      return;
    case 'crewAssignmentChanged':
      await publishEvent(PackageVisitCrewAssignmentChangedEvent, image.payload, options);
  }
}
