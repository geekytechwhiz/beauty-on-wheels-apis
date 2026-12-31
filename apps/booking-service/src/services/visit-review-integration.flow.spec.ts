/* eslint-disable mvrx/no-direct-dynamodb -- test-only: inspects a throwaway DynamoDB Local table */
/**
 * What Booking gives the review service: events with completions, and the visit as it was delivered.
 *
 *   BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 npx jest visit-review-integration.flow
 */
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

import type { PackageVisitRecord } from '../types/package-visit.types';
import { createLocalTable, createWorld, useLocalTable, type World } from './rolling-plan.test-helper';

const { endpoint, table } = useLocalTable('booking-visit-review');
const describeLocal = endpoint ? describe : describe.skip;
jest.setTimeout(60_000);

const DONE = '2027-01-05T03:00:00.000Z';

describeLocal('Visit completions for the review service', () => {
  const saved = process.env.PACKAGE_VISIT_EVENTS_ENABLED;
  let world: World;
  let visit: PackageVisitRecord;

  beforeAll(() => createLocalTable(endpoint!, table));
  afterEach(() => {
    if (saved === undefined) delete process.env.PACKAGE_VISIT_EVENTS_ENABLED;
    else process.env.PACKAGE_VISIT_EVENTS_ENABLED = saved;
  });
  beforeEach(async () => {
    world = await createWorld({ now: '2027-01-01T01:30:00.000Z' });
    const plan = await world.buy();
    const planned = (await world.visits(plan.planId)).find((item) => item.scheduleStartDate === '2027-01-05')!;
    visit = {
      ...planned,
      status: 'IN_PROGRESS',
      startedAt: '2027-01-05T02:30:00.000Z',
      startedBy: 'staff-1',
      crewAssignment: { crewId: 'crew-1', assignedStaffIds: ['staff-1', 'staff-2'], assignedAt: DONE, assignedBy: 'owner-1' },
      version: planned.version + 1,
    };
    await world.plans.saveVisit(visit, planned.version);
  });

  const outbox = async () => {
    const client = DynamoDBDocumentClient.from(new DynamoDBClient({ endpoint, region: 'ap-south-1' }));
    const { Items } = await client.send(new QueryCommand({
      TableName: table, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `VISIT#${visit.visitId}`, ':sk': 'OUTBOX#' },
    }));
    return Items ?? [];
  };
  const stored = async () => (await world.visits(visit.planId)).find((item) => item.visitId === visit.visitId)!;
  const complete = async () => {
    const { PackageVisitsService } = await import('./package-visits.service');
    const service = new PackageVisitsService(world.plans, {} as never, {} as never, { listBlockingVisitIssues: async () => [] });
    return service.applyComplete(await world.plan(visit.planId), await stored(), 'staff-1', DONE, { checklist: [{ itemId: 'wash', label: 'Washed', done: true }] });
  };
  const review = async (decision: string) => {
    const { VisitCompletionService } = await import('./visit-completion.service');
    const service = new VisitCompletionService(world.plans, { listBlockingVisitIssues: async () => [] }, {} as never, {} as never);
    return service.review({
      pathParameters: { visitId: visit.visitId },
      body: { decision, note: 'Checked by operations' },
      event: { headers: { 'Idempotency-Key': `review-${visit.visitId}` } },
      context: { authContext: { userId: 'admin-1', roles: ['admin'] } },
    } as never);
  };
  const snapshot = async (planId = visit.planId) => {
    const { getVisitExecutionSnapshot } = await import('../handlers/plan-checkout-v2');
    return (await getVisitExecutionSnapshot({ planId, visitId: visit.visitId })) as { data?: Record<string, unknown>; error?: { statusCode: number } };
  };

  it('writes no event while the switch is off', async () => {
    delete process.env.PACKAGE_VISIT_EVENTS_ENABLED;
    await complete();
    await review('APPROVED');
    expect(await stored()).toMatchObject({ status: 'COMPLETED', validationStatus: 'APPROVED', payoutEligible: true });
    expect(await outbox()).toEqual([]);
  });

  it('commits one event with the completion and one with the decision, and changes nothing else', async () => {
    delete process.env.PACKAGE_VISIT_EVENTS_ENABLED;
    const before = await stored();
    process.env.PACKAGE_VISIT_EVENTS_ENABLED = 'true';
    await complete();
    await complete(); // A repeated completion answers with the stored visit.
    const after = await stored();
    expect(after).toMatchObject({ status: 'COMPLETED', validationStatus: 'PENDING_REVIEW', payoutEligible: false, version: before.version + 1 });
    expect(await outbox()).toEqual([
      expect.objectContaining({
        entityType: 'PackageVisitOutbox',
        change: 'completed',
        payload: {
          visitId: visit.visitId, planId: visit.planId, customerId: visit.customerId, vendorId: 'vendor-1',
          aggregateVersion: after.version, completedAt: DONE,
        },
      }),
    ]);

    await review('REJECTED');
    expect((await outbox()).map((item) => [item.change, item.payload.decision])).toEqual(
      expect.arrayContaining([['completed', undefined], ['completionReviewed', 'rejected']]),
    );
    expect(await stored()).toMatchObject({ status: 'COMPLETED', validationStatus: 'REJECTED', payoutEligible: false });
  });

  it('writes no event when the completion loses a race', async () => {
    process.env.PACKAGE_VISIT_EVENTS_ENABLED = 'true';
    const { visitCompletedOutbox } = await import('../domain/visit-events');
    const next = { ...visit, status: 'COMPLETED' as const, completedAt: DONE, version: visit.version + 1 };
    await expect(world.plans.saveVisit(next, visit.version - 1, visitCompletedOutbox(next))).rejects.toBeDefined();
    expect(await outbox()).toEqual([]);
  });

  it('answers with the delivered visit, and the same 404 for a wrong plan', async () => {
    await complete();
    const { data } = await snapshot();
    expect(data).toMatchObject({
      visitId: visit.visitId, planId: visit.planId, customerId: visit.customerId, packageId: 'pkg-1', serviceId: 'exterior-wash', categoryId: 'wash',
      communityId: 'community-1', status: 'COMPLETED', completedAt: DONE, validationStatus: 'PENDING_REVIEW', paid: true,
      crewId: 'crew-1', actualStaffIds: ['staff-1'], serviceLocalDate: '2027-01-05', serviceTimezone: 'Asia/Kolkata',
    });
    expect(JSON.stringify(data)).not.toMatch(/registration|parking|phone/i);
    expect((await snapshot('another-plan')).error).toMatchObject({ statusCode: 404 });
  });
});
