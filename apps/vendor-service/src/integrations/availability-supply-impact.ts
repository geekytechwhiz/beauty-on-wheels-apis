import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { VendorCommitmentSupply } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';

import { env } from '../configs/env.config';

const logger = createLogger({ service: 'availability-supply-impact', redactPII: true });

/**
 * Asks Availability whether a smaller supply still covers every held and sold visit.
 * Anything except a clear yes counts as a risk, so an administrator has to decide. A pool that
 * was never generated has sold nothing.
 */
export class AvailabilitySupplyImpactClient {
  constructor(private readonly lambda: Pick<LambdaClient, 'send'> = new LambdaClient({})) {}

  async reservationsAtRisk(proposedSupply: VendorCommitmentSupply): Promise<boolean> {
    const functionName = env.AVAILABILITY_SUPPLY_IMPACT_FUNCTION.trim();
    try {
      if (!functionName) throw new Error('AVAILABILITY_SUPPLY_IMPACT_FUNCTION is not configured');
      // Lambda invoke, not DynamoDB. The shared lint rule treats every client.send() call as a table access.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      const output = await this.lambda.send(new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify({ proposedSupply })),
      }));
      const decoded = output.Payload
        ? JSON.parse(Buffer.from(output.Payload).toString('utf8')) as { data?: { outcome?: string; reasons?: string[] } }
        : {};
      const outcome = output.FunctionError ? undefined : decoded.data?.outcome;
      logger.info({ event: 'supply_impact_assessed', commitmentId: proposedSupply.commitmentId, outcome: outcome ?? 'unavailable' });
      if (outcome === 'noReduction' || outcome === 'reductionSafe') return false;
      return !(outcome === 'notReady' && decoded.data?.reasons?.includes('capacityPoolNotGenerated'));
    } catch (error) {
      logger.error({
        event: 'supply_impact_unavailable',
        commitmentId: proposedSupply.commitmentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
  }
}
