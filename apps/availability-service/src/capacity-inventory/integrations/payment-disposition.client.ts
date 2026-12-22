import { createLogger } from '@api-hub/observability';
import { z } from 'zod';

import { PAYMENT_DISPOSITION, type PaymentDisposition } from '../domain/reservation-constants';
import { CAPACITY_METRIC, recordCapacityMetric } from '../services/capacity-metrics';
import type { PaymentDispositionProvider } from '../services/capacity-reservation.service';
import { SdkLambdaInvoker, type LambdaInvoker } from './vendor-supply.client';

const logger = createLogger({ service: 'availability-payment-disposition-client', redactPII: true });

const ResponseSchema = z.object({
  data: z.object({
    paymentAttemptId: z.string().min(1),
    disposition: z.enum([
      PAYMENT_DISPOSITION.NO_PAYMENT_INITIATED,
      PAYMENT_DISPOSITION.FAILED,
      PAYMENT_DISPOSITION.PENDING,
      PAYMENT_DISPOSITION.CAPTURED,
      PAYMENT_DISPOSITION.UNKNOWN,
    ]),
  }).passthrough(),
});

/**
 * Asks Booking Service (`getPlanPaymentDisposition`, IAM invoke) whether money may
 * be in flight for a checkout hold. Any failure answers `unknown`, which defers
 * expiry: a hold is never released on a guess.
 */
export class LambdaPaymentDispositionProvider implements PaymentDispositionProvider {
  constructor(
    private readonly functionName: string,
    private readonly invoker: LambdaInvoker = new SdkLambdaInvoker(),
    private readonly timeoutMs = 3_000,
  ) {}

  async getDisposition(paymentAttemptId: string, correlationId?: string): Promise<PaymentDisposition> {
    try {
      const output = await this.invoker.invoke(this.functionName, { paymentAttemptId, correlationId }, this.timeoutMs);
      if (output.functionError) throw new Error(`function error ${output.functionError}`);
      const parsed = ResponseSchema.safeParse(JSON.parse(output.payload || '{}'));
      if (!parsed.success || parsed.data.data.paymentAttemptId !== paymentAttemptId) {
        throw new Error('payment disposition response violates the contract');
      }
      return parsed.data.data.disposition;
    } catch (error) {
      recordCapacityMetric(CAPACITY_METRIC.PAYMENT_DISPOSITION_UNAVAILABLE);
      logger.warn({
        event: 'payment_disposition_unavailable',
        paymentAttemptId,
        correlationId,
        error: error instanceof Error ? error.message : String(error),
      });
      return PAYMENT_DISPOSITION.UNKNOWN;
    }
  }
}

export function paymentDispositionProviderFromEnv(
  source: NodeJS.ProcessEnv = process.env,
): PaymentDispositionProvider | undefined {
  const functionName = source.BOOKING_PAYMENT_DISPOSITION_FUNCTION?.trim();
  return functionName ? new LambdaPaymentDispositionProvider(functionName) : undefined;
}
