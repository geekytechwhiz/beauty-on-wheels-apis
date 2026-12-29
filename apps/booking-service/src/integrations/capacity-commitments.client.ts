import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { VendorCommitmentSupplySchema, type VendorCommitmentSupply } from '@api-hub/event-platform';

import { env } from '../configs/env.config';
import { BookingError } from '../errors';

export interface CapacityCommitmentGateway {
  /**
   * Capacity the vendor committed, with crews and working hours. Commitments in the old
   * slot-unit format name no crews and are left out.
   */
  listSupply(vendorId: string): Promise<VendorCommitmentSupply[]>;
}

export class LambdaCapacityCommitmentGateway implements CapacityCommitmentGateway {
  constructor(private readonly lambda: LambdaClient = new LambdaClient({})) {}

  async listSupply(vendorId: string): Promise<VendorCommitmentSupply[]> {
    const functionName = env.VENDOR_COMMITMENT_SUPPLY_FUNCTION.trim();
    if (!functionName) throw unavailable('VENDOR_COMMITMENT_SUPPLY_FUNCTION is not configured');
    let output;
    try {
      // Lambda invoke, not DynamoDB.
      // eslint-disable-next-line mvrx/no-direct-dynamodb
      output = await this.lambda.send(new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify({ vendorId })),
      }));
    } catch {
      throw unavailable('Vendor Service could not be invoked');
    }
    if (output.FunctionError) throw unavailable('Vendor Service failed while reading commitments');
    let parsed: unknown;
    try {
      parsed = JSON.parse(output.Payload ? Buffer.from(output.Payload).toString('utf8') : '');
    } catch {
      throw unavailable('Vendor Service returned an unreadable commitment response');
    }
    return parseCommitmentSupply(parsed);
  }
}

export function parseCommitmentSupply(payload: unknown): VendorCommitmentSupply[] {
  const items = (payload as { data?: { items?: unknown } } | null)?.data?.items;
  if (!Array.isArray(items)) throw unavailable('Vendor Service did not return commitments');
  return items.flatMap((item: { supply?: unknown } | null) => {
    if (!item?.supply) return [];
    const supply = VendorCommitmentSupplySchema.safeParse(item.supply);
    // A partial list would understate a crew's capacity, so an unreadable commitment fails the read.
    if (!supply.success) throw unavailable('Vendor Service returned an unreadable commitment');
    return [supply.data];
  });
}

function unavailable(message: string): BookingError {
  return new BookingError('DEPENDENCY_UNAVAILABLE', message, 502, undefined, true);
}

let gateway: CapacityCommitmentGateway | undefined;

export function getCapacityCommitmentGateway(): CapacityCommitmentGateway {
  gateway ??= new LambdaCapacityCommitmentGateway();
  return gateway;
}
