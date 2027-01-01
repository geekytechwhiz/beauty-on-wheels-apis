import { marshall } from '@aws-sdk/util-dynamodb';
import * as eventPlatform from '@api-hub/event-platform';
import type { DynamoDBStreamEvent } from 'aws-lambda';

import { handleBookingConfirmedEvent } from './booking-confirmed-event';

jest.mock('@api-hub/event-platform', () => ({
  ...jest.requireActual('@api-hub/event-platform'),
  publishEvent: jest.fn(),
}));
jest.mock('../events/configure-booking-event-platform', () => ({ ensureBookingEventPlatform: jest.fn() }));

const publish = eventPlatform.publishEvent as jest.Mock;

function stream(entityType: string, change: string, payload = { planId: 'plan-1' }, eventName = 'INSERT') {
  const image = { entityType, change, payload, eventId: 'event-1', idempotencyKey: 'key-1', correlationId: 'correlation-1' };
  return { Records: [{ eventName, dynamodb: { NewImage: marshall(image) } }] } as unknown as DynamoDBStreamEvent;
}

describe('booking outbox publisher', () => {
  beforeEach(() => publish.mockReset().mockResolvedValue(undefined));

  it.each([
    ['PackageVisitOutbox', 'completed', eventPlatform.PackageVisitCompletedEvent],
    ['PackageVisitOutbox', 'completionReviewed', eventPlatform.PackageVisitCompletionReviewedEvent],
    ['PackageVisitOutbox', 'started', eventPlatform.PackageVisitStartedEvent],
    ['PackageVisitOutbox', 'rescheduled', eventPlatform.PackageVisitRescheduledEvent],
    ['PackageVisitOutbox', 'cancelled', eventPlatform.PackageVisitCancelledEvent],
    ['PackageVisitOutbox', 'crewAssignmentChanged', eventPlatform.PackageVisitCrewAssignmentChangedEvent],
    ['VisitIssueOutbox', 'reported', eventPlatform.VisitIssueReportedEvent],
    ['VisitIssueOutbox', 'updated', eventPlatform.VisitIssueUpdatedEvent],
    ['CustomerPlanBillingOutbox', 'renewalDue', eventPlatform.CustomerPlanRenewalDueEvent],
    ['CustomerPlanBillingOutbox', 'renewed', eventPlatform.CustomerPlanRenewedEvent],
    ['CustomerPlanBillingOutbox', 'paymentFailed', eventPlatform.CustomerPlanPaymentFailedEvent],
    ['CustomerPlanBillingOutbox', 'switchPaymentDue', eventPlatform.CustomerPlanSwitchPaymentDueEvent],
  ])('publishes %s %s as its own event with the stored identity', async (entityType, change, definition) => {
    await handleBookingConfirmedEvent(stream(entityType, change));
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(definition, { planId: 'plan-1' }, {
      eventId: 'event-1', idempotencyKey: 'key-1', meta: { correlationId: 'correlation-1' },
    });
  });

  it('ignores rows that are not new and rows that are not outbox rows', async () => {
    await handleBookingConfirmedEvent(stream('PackageVisitOutbox', 'started', undefined, 'MODIFY'));
    await handleBookingConfirmedEvent(stream('PackageVisit', 'started'));
    expect(publish).not.toHaveBeenCalled();
  });

  it('lets the stream retry when the bus refuses an event', async () => {
    publish.mockRejectedValueOnce(new Error('bus unavailable'));
    await expect(handleBookingConfirmedEvent(stream('PackageVisitOutbox', 'started'))).rejects.toThrow('bus unavailable');
  });
});
