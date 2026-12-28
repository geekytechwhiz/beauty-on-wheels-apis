import type { LambdaClient } from '@aws-sdk/client-lambda';
import type { VendorCommitmentSupply } from '@api-hub/event-platform';

import { env } from '../configs/env.config';
import { AvailabilitySupplyImpactClient } from './availability-supply-impact';

const supply = { commitmentId: 'cmt-1' } as VendorCommitmentSupply;

function clientReturning(payload: unknown, extra: Record<string, unknown> = {}) {
  const send = jest.fn().mockResolvedValue({ Payload: Buffer.from(JSON.stringify(payload)), ...extra });
  return { send, client: new AvailabilitySupplyImpactClient({ send } as unknown as Pick<LambdaClient, 'send'>) };
}

describe('AvailabilitySupplyImpactClient', () => {
  const configured = env.AVAILABILITY_SUPPLY_IMPACT_FUNCTION;
  beforeEach(() => { env.AVAILABILITY_SUPPLY_IMPACT_FUNCTION = 'assess'; });
  afterAll(() => { env.AVAILABILITY_SUPPLY_IMPACT_FUNCTION = configured; });

  it.each([
    ['noReduction', [], false],
    ['reductionSafe', [], false],
    ['deficit', [], true],
    ['indeterminate', [], true],
    ['notReady', ['capacityPoolNotGenerated'], false],
    ['notReady', ['generationInProgress'], true],
  ])('outcome %s %j means at risk = %s', async (outcome, reasons, expected) => {
    const { client, send } = clientReturning({ data: { outcome, reasons } });
    await expect(client.reservationsAtRisk(supply)).resolves.toBe(expected);
    expect(JSON.parse(Buffer.from(send.mock.calls[0][0].input.Payload).toString())).toEqual({ proposedSupply: supply });
  });

  it('counts as at risk when Availability fails, answers an error or is not configured', async () => {
    await expect(clientReturning({ errorMessage: 'boom' }, { FunctionError: 'Unhandled' }).client.reservationsAtRisk(supply)).resolves.toBe(true);
    await expect(clientReturning({ error: { code: 'X' } }).client.reservationsAtRisk(supply)).resolves.toBe(true);
    env.AVAILABILITY_SUPPLY_IMPACT_FUNCTION = '';
    await expect(clientReturning({ data: { outcome: 'noReduction' } }).client.reservationsAtRisk(supply)).resolves.toBe(true);
  });
});
