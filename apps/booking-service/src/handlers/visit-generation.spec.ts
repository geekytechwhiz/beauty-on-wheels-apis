import type { SQSEvent } from 'aws-lambda';

import { generatePlanVisits } from './visit-generation';

const runQuietly = jest.fn();
const run = jest.fn();
jest.mock('../services/visit-generation.service', () => ({ getVisitGenerationService: () => ({ runQuietly, run }) }));

const message = (planId: string, patch: object = {}) => JSON.stringify({ schemaVersion: 1, planId, dueAt: '2027-01-03T18:30:00.000Z', correlationId: 'c-1', ...patch });
const batch = (...bodies: string[]) => ({ Records: bodies.map((body, index) => ({ messageId: `m-${index}`, body })) }) as unknown as SQSEvent;

describe('generatePlanVisits', () => {
  beforeEach(() => { runQuietly.mockReset().mockResolvedValue({ status: 'done', created: 1, updated: 0 }); run.mockReset(); });

  it('one unreadable message goes back alone; the rest of the batch is done', async () => {
    const result = await generatePlanVisits(batch(message('p-1'), 'not json', message('p-2', { schemaVersion: 2 }), message('p-3', { dueAt: 'soon' }), message('p-4')));
    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: 'm-1' }, { itemIdentifier: 'm-2' }, { itemIdentifier: 'm-3' }] });
    expect(runQuietly.mock.calls.map(([planId]) => planId)).toEqual(['p-1', 'p-4']);
  });

  it('a plan that fails is retried from its own schedule, not from the queue', async () => {
    runQuietly.mockResolvedValueOnce(undefined);
    expect(await generatePlanVisits(batch(message('p-1'), message('p-2')))).toEqual({ batchItemFailures: [] });
    expect(runQuietly).toHaveBeenCalledTimes(2);
  });

  it('repairs one plan when invoked directly, and refuses anything else', async () => {
    run.mockResolvedValue({ status: 'done', created: 0, updated: 2 });
    expect(await generatePlanVisits({ planId: 'p-9' })).toEqual({ status: 'done', created: 0, updated: 2 });
    await expect(generatePlanVisits({ planId: 'p-9', force: true } as { planId: string })).rejects.toThrow();
  });
});
