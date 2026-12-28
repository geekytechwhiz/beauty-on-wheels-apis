/**
 * Load check of the due-work index and the generator on DynamoDB Local. Off unless asked for:
 *
 *   BOOKING_DYNAMODB_LOCAL_ENDPOINT=http://localhost:8765 BOOKING_LOAD_PLANS=1000,10000 npx jest visit-generation.load
 *
 * It proves counts and request numbers; times on DynamoDB Local say nothing about DynamoDB itself.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { createLocalTable, createWorld, useLocalTable } from './rolling-plan.test-helper';

const { endpoint, table } = useLocalTable('booking-load');
const sizes = (process.env.BOOKING_LOAD_PLANS ?? '').split(',').map(Number).filter((size) => size > 0);
const describeLoad = endpoint && sizes.length > 0 ? describe : describe.skip;
jest.setTimeout(600_000);

const DUE = '2027-01-03T18:30:00.000Z';

describeLoad('due work at scale', () => {
  beforeAll(() => createLocalTable(endpoint!, table));

  it.each(sizes.map((size) => [size]))('%i schedules: every due plan is handed out once, page by page, without a scan', async (size) => {
    const world = await createWorld({ now: DUE, env: { VISIT_GENERATION_SHARDS: '8', VISIT_GENERATION_QUEUE_URL: 'https://queue.test', VISIT_GENERATION_DISPATCH_LIMIT: '5000' } });
    const { dueShard } = await import('../domain/visit-generation');
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ endpoint, region: 'ap-south-1' }));
    const rows = Array.from({ length: size }, (_, index) => {
      const planId = `load-${size}-${index}`;
      // One in ten is due; the rest wait for a later day.
      const at = index % 10 === 0 ? DUE : '2027-01-05T18:30:00.000Z';
      return { PK: `CUSTOMER_PLAN#${planId}`, SK: 'SCHEDULE#CURRENT', planId, nextGenerationAt: at, GSI2PK: `VISIT_GENERATION_DUE#${dueShard(planId, 8)}`, GSI2SK: `${at}#${planId}` };
    });
    for (let i = 0; i < rows.length; i += 500) {
      await Promise.all(Array.from({ length: 20 }, (_, part) => rows.slice(i + part * 25, i + (part + 1) * 25)).filter((part) => part.length > 0)
        .map((part) => doc.send(new BatchWriteCommand({ RequestItems: { [table]: part.map((Item) => ({ PutRequest: { Item } })) } }))));
    }
    world.at('2027-01-03T18:31:00.000Z');
    const reads = jest.spyOn(world.schedules, 'listDue');
    const started = Date.now();
    let rounds = 0;
    for (;;) {
      const [left, right] = await Promise.all([world.generation.dispatchDue(), world.generation.dispatchDue()]);
      rounds += 1;
      if (left.dispatched + right.dispatched === 0) break;
    }
    const handedOut = world.sent.map((message) => message.planId);
    expect(handedOut).toHaveLength(size / 10);
    expect(new Set(handedOut).size).toBe(size / 10);
    // Reads grow with the work that is due, not with the number of customers.
    expect(reads.mock.calls.length).toBeLessThanOrEqual((size / 10 / 50) * 4 + rounds * 2 * 16);
    console.warn(JSON.stringify({ schedules: size, due: size / 10, dispatcherRounds: rounds, indexReads: reads.mock.calls.length, milliseconds: Date.now() - started }));
  });

  it('300 plans of one community: a day of growth writes only what is new', async () => {
    const world = await createWorld({ now: '2027-01-01T01:30:00.000Z', poolMinutes: 10_000_000, env: { VISIT_GENERATION_SHARDS: '8' } });
    const planIds: string[] = [];
    for (let i = 0; i < 300; i += 20) planIds.push(...(await Promise.all(Array.from({ length: 20 }, () => world.buy()))).map((plan) => plan.planId));
    world.at('2027-01-03T18:31:00.000Z');
    const started = Date.now();
    const results = [];
    for (let i = 0; i < planIds.length; i += 25) results.push(...await Promise.all(planIds.slice(i, i + 25).map((planId) => world.generation.run(planId))));
    expect(results.every((result) => result.status === 'done' && result.created === 1 && result.updated === 0)).toBe(true);
    const milliseconds = Date.now() - started;
    // Delivered twice: nothing more.
    const again = await Promise.all(planIds.slice(0, 50).map((planId) => world.generation.run(planId)));
    expect(again.every((result) => result.created === 0)).toBe(true);
    console.warn(JSON.stringify({ plans: planIds.length, visitsWritten: results.length, milliseconds }));
  });
});
