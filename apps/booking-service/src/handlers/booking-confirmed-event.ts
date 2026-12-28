import type { DynamoDBStreamEvent } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import {
  BookingConfirmedEvent,
  CustomerPlanActivatedEvent,
  CustomerPlanCancelledEvent,
  CustomerPlanScheduleChangedEvent,
  publishEvent,
  type BookingConfirmedPayload,
} from '@api-hub/event-platform';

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
 * Publishes atomic outbox inserts (booking confirmed, customer plan activated, cancelled or rescheduled). Throwing on failure lets
 * DynamoDB Streams retry; consumers deduplicate using the stable event key.
 */
export async function handleBookingConfirmedEvent(event: DynamoDBStreamEvent): Promise<void> {
  ensureBookingEventPlatform();
  for (const record of event.Records) {
    if (record.eventName !== 'INSERT' || !record.dynamodb?.NewImage) continue;
    const image = unmarshall(record.dynamodb.NewImage as any) as ConfirmationOutboxRecord | CustomerPlanActivationOutboxRecord | CustomerPlanChangeOutboxRecord;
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
    if (image.entityType !== 'BookingConfirmationOutbox') continue;
    const outbox = image;
    await publishEvent(BookingConfirmedEvent, outbox.payload, {
      eventId: outbox.eventId,
      idempotencyKey: outbox.idempotencyKey,
      meta: { correlationId: outbox.correlationId },
    });
  }
}
