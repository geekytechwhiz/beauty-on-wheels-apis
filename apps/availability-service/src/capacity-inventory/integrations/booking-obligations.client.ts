import {
  CapacityScopeObligationsResponseSchema,
  type CapacityScopeObligationsSummary,
} from '@api-hub/event-platform';

import { CAPACITY_ERROR, capacityError } from '../domain/reservation-errors';
import { SdkLambdaInvoker, type LambdaInvoker } from './vendor-supply.client';

export interface BookingObligationsProvider {
  summarize(input: { communityIds: string[]; vendorIds: string[]; correlationId?: string }): Promise<CapacityScopeObligationsSummary>;
}

/**
 * Asks Booking Service (`getCapacityScopeObligations`, IAM invoke) how many
 * customer obligations exist for a scope. Unlike payment disposition, a failure
 * here throws: fresh initialization must be proven, never assumed.
 */
export class LambdaBookingObligationsProvider implements BookingObligationsProvider {
  constructor(
    private readonly functionName: string,
    private readonly invoker: LambdaInvoker = new SdkLambdaInvoker(),
    private readonly timeoutMs = 55_000,
  ) {}

  async summarize(input: { communityIds: string[]; vendorIds: string[]; correlationId?: string }): Promise<CapacityScopeObligationsSummary> {
    let raw: unknown;
    try {
      const output = await this.invoker.invoke(this.functionName, input, this.timeoutMs);
      if (output.functionError) throw new Error(`function error ${output.functionError}`);
      raw = JSON.parse(output.payload || '{}');
    } catch (error) {
      throw capacityError(CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE, `Booking obligation summary unavailable: ${(error as Error).message}`);
    }
    const parsed = CapacityScopeObligationsResponseSchema.safeParse(raw);
    if (!parsed.success) throw capacityError(CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE, 'Booking obligation summary violates the contract');
    if ('error' in parsed.data) {
      throw capacityError(CAPACITY_ERROR.DEPENDENCY_UNAVAILABLE, `Booking obligation summary failed: ${parsed.data.error.code} ${parsed.data.error.message}`);
    }
    return parsed.data.data;
  }
}

/** Not configured → fresh-init assessment refuses to run (DEPENDENCY_MISCONFIGURED). */
export function bookingObligationsProviderFromEnv(source: NodeJS.ProcessEnv = process.env): BookingObligationsProvider | undefined {
  const functionName = source.BOOKING_CAPACITY_SCOPE_OBLIGATIONS_FUNCTION?.trim();
  return functionName ? new LambdaBookingObligationsProvider(functionName) : undefined;
}
