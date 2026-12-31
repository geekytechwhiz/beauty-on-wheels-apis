import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { createChildLogger, createLogger } from '@api-hub/observability';

import { ChannelError, CHANNEL_ERROR_CODE, maskPhone } from '../errors/channel-error';
import { IncomingMessage } from '../types/whatsapp';

const logger = createChildLogger(createLogger({ service: 'whatsapp-channel-service', redactPII: true }), {
  component: 'availability-interaction',
});

const PAYLOAD = /^availability:([^:]+):([^:]+):([^:]+):(\d{4}-\d{2}-\d{2}):(available|unavailable)$/;

export interface AvailabilityAnswer {
  vendorId: string;
  staffId: string;
  userId: string;
  date: string;
  status: 'available' | 'unavailable';
}

export function parseAvailabilityPayload(message: IncomingMessage): AvailabilityAnswer | undefined {
  const raw = message.interactiveId?.trim() || '';
  const match = PAYLOAD.exec(raw);
  if (!match) return undefined;
  return {
    vendorId: match[1],
    staffId: match[2],
    userId: match[3],
    date: match[4],
    status: match[5] as 'available' | 'unavailable',
  };
}

export class AvailabilityInteractionService {
  constructor(
    private readonly functionName: string,
    private readonly invoke: (functionName: string, payload: unknown) => Promise<unknown> = invokeLambda,
  ) {}

  async handle(message: IncomingMessage, linkedUserId: string | undefined): Promise<boolean> {
    const answer = parseAvailabilityPayload(message);
    if (!answer) return false;
    if (!linkedUserId || linkedUserId !== answer.userId) {
      throw new ChannelError(CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR, 'WhatsApp reply is not linked to this staff member', {
        metadata: { field: 'from' },
      });
    }
    if (!this.functionName.trim()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.UNAVAILABLE, 'Staff availability service is not configured', { retryable: true });
    }
    const result = await this.invoke(this.functionName, answer);
    logger.info({
      event: 'staff_availability_updated_from_whatsapp',
      vendorId: answer.vendorId,
      staffId: answer.staffId,
      date: answer.date,
      status: answer.status,
      phoneMasked: maskPhone(message.from),
    });
    if (result && typeof result === 'object' && 'error' in (result as object)) {
      throw new ChannelError(CHANNEL_ERROR_CODE.UNAVAILABLE, 'Staff availability could not be updated', { retryable: true });
    }
    return true;
  }
}

let lambda: LambdaClient | undefined;

async function invokeLambda(functionName: string, payload: unknown): Promise<unknown> {
  lambda ??= new LambdaClient({ maxAttempts: 2 });
  const output = await lambda.send(new InvokeCommand({
    FunctionName: functionName,
    Payload: Buffer.from(JSON.stringify(payload)),
  }));
  if (output.FunctionError) {
    throw new ChannelError(CHANNEL_ERROR_CODE.UNAVAILABLE, 'Staff availability service failed', { retryable: true });
  }
  const raw = Buffer.from(output.Payload ?? []).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}
