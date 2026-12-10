import { timingSafeEqual } from 'node:crypto';
import { APIGatewayProxyResult } from 'aws-lambda';
import { createChildLogger, createLogger } from '@api-hub/observability';
import { ApiResponse, ErrorBody } from '@api-hub/utils';
import { loadConfig } from '../config/env';
import { ChannelError, CHANNEL_ERROR_CODE, isChannelError } from '../errors/channel-error';
import { HttpRequest, HttpResponse } from './webhook-http';
import { SendNotificationCommand, WhatsAppMessageService } from './whatsapp-message.service';

const logger = createChildLogger(createLogger({ service: 'whatsapp-channel-service', redactPII: true }), {
  component: 'whatsapp-messages-http',
});

const SEND_FAILED_MESSAGE = 'Failed to send WhatsApp message';

export function isSendMessageRequest(request: Pick<HttpRequest, 'method' | 'path'>): boolean {
  return request.method === 'POST' && request.path.endsWith('/whatsapp/messages');
}

export async function handleSendMessageRequest(
  request: HttpRequest,
  serviceFactory: () => Promise<Pick<WhatsAppMessageService, 'send' | 'sendText'>>,
): Promise<HttpResponse> {
  const correlationId = header(request.headers, 'x-correlation-id') || `corr-${Date.now()}`;
  logger.info({
    event: 'whatsapp_send_request_received',
    correlationId,
    method: request.method,
    path: request.path,
  });

  try {
    assertCallerAuthorized(request.headers);
    const command = readCommand(request.rawBody, correlationId, header(request.headers, 'x-idempotency-key'));
    const service = await serviceFactory();
    const result = await service.send(command);
    return fromApi(ApiResponse.ok(
      {
        notificationId: result.notificationId,
        messageId: result.messageId,
        to: result.to,
        status: result.status,
        purpose: result.purpose,
        templateKey: result.templateKey,
        idempotentReplay: result.idempotentReplay === true,
      },
      {
        title: result.idempotentReplay ? 'Replayed' : 'Submitted',
        description: result.idempotentReplay
          ? 'Idempotent replay of a prior WhatsApp submission'
          : 'WhatsApp message submitted to Meta',
        severity: 'SUCCESS',
      },
      { correlationId },
    ));
  } catch (error) {
    const channel = normalizeError(error);
    logger.error({
      event: 'whatsapp_send_failed',
      correlationId,
      code: channel.code,
      denialSource: channel.metadata?.denialSource,
      metaErrorCode: channel.metadata?.metaErrorCode,
      metaFbtraceId: channel.metadata?.metaFbtraceId,
    });
    return fromApi(toErrorResponse(channel, correlationId));
  }
}

function assertCallerAuthorized(headers: Record<string, string | undefined>): void {
  let expected: string | undefined;
  try {
    expected = loadConfig().serviceAuthToken;
  } catch {
    expected = undefined;
  }
  if (!expected) return;
  const authorization = header(headers, 'authorization');
  const provided = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!provided || !safeEqual(provided, expected)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.AUTHENTICATION_ERROR, 'Caller is not authorized', {
      metadata: { denialSource: 'serviceAuthToken' },
    });
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readCommand(
  rawBody: string,
  correlationId: string,
  idempotencyHeader: string | undefined,
): SendNotificationCommand {
  if (!rawBody.trim()) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Request body is required', {
      metadata: { field: 'body' },
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Request body must be JSON', {
      metadata: { field: 'body' },
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Request body must be a JSON object', {
      metadata: { field: 'body' },
    });
  }
  const record = parsed as Record<string, unknown>;
  return {
    to: record.to,
    message: record.message,
    purpose: record.purpose,
    templateKey: record.templateKey,
    locale: record.locale,
    parameters: record.parameters,
    correlationId: record.correlationId ?? correlationId,
    idempotencyKey: record.idempotencyKey ?? idempotencyHeader,
  };
}

function normalizeError(error: unknown): ChannelError {
  if (isChannelError(error)) return error;
  const name = error instanceof Error ? error.name : '';
  const text = error instanceof Error ? error.message : '';
  if (
    name === 'AccessDeniedException'
    || name === 'AccessDenied'
    || /not authorized to perform: secretsmanager:getsecretvalue/i.test(text)
    || /accessdenied/i.test(text)
  ) {
    return new ChannelError(
      CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING,
      'Cannot read WhatsApp credentials from Secrets Manager (access denied). Set WHATSAPP_TOKEN for local serverless-offline, or grant secretsmanager:GetSecretValue on WHATSAPP_SECRET_NAME.',
      {
        metadata: {
          field: 'WHATSAPP_SECRET_NAME',
          denialSource: 'awsSecretsManager',
          errorName: name || 'AccessDenied',
        },
      },
    );
  }
  if (/WHATSAPP_(ACCESS_TOKEN|TOKEN|PHONE_NUMBER_ID|API_VERSION|SECRET_NAME)|missing required fields/i.test(text)) {
    return new ChannelError(CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING, 'WhatsApp configuration is incomplete');
  }
  logger.error({ event: 'whatsapp_send_unexpected', errorName: name || 'Error' });
  return new ChannelError(CHANNEL_ERROR_CODE.WHATSAPP_SEND_FAILED, SEND_FAILED_MESSAGE);
}

function toErrorResponse(error: ChannelError, correlationId: string): APIGatewayProxyResult {
  const field = typeof error.metadata?.field === 'string' ? error.metadata.field : undefined;
  const mapped = publicError(error);
  const message = { title: 'Error', description: mapped.message, severity: 'ERROR' as const };
  const body = errorBody(mapped.code, mapped.message, field, error);
  const options = { correlationId };
  if (mapped.statusCode === 400) return ApiResponse.badRequest(message, options, body);
  if (mapped.statusCode === 401) return ApiResponse.unauthorized(message, options, body);
  if (mapped.statusCode === 403) return ApiResponse.forbidden(message, options, body);
  if (mapped.statusCode === 500) return ApiResponse.internalServerError(message, options, body);
  return ApiResponse.error(mapped.statusCode, message, options, body);
}

function publicError(error: ChannelError): { statusCode: number; code: string; message: string } {
  switch (error.code) {
    case CHANNEL_ERROR_CODE.VALIDATION_ERROR:
      return { statusCode: 400, code: CHANNEL_ERROR_CODE.VALIDATION_ERROR, message: error.message };
    case CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING:
      return { statusCode: 500, code: CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING, message: error.message };
    case CHANNEL_ERROR_CODE.AUTHENTICATION_ERROR:
      return { statusCode: 401, code: 'WHATSAPP_AUTH_FAILED', message: SEND_FAILED_MESSAGE };
    case CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR:
      return { statusCode: 403, code: 'WHATSAPP_AUTH_FAILED', message: error.message.includes('consent') || error.message.includes('allowlist') ? error.message : SEND_FAILED_MESSAGE };
    case CHANNEL_ERROR_CODE.TIMEOUT:
      return { statusCode: 504, code: 'WHATSAPP_SEND_FAILED', message: SEND_FAILED_MESSAGE };
    default:
      return { statusCode: error.statusCode >= 400 ? error.statusCode : 502, code: 'WHATSAPP_SEND_FAILED', message: SEND_FAILED_MESSAGE };
  }
}

function errorBody(code: string, text: string, field: string | undefined, error: ChannelError): ErrorBody & { message: string } {
  const details: NonNullable<ErrorBody['details']> = [
    field ? { field, message: text } : { message: text },
  ];
  if (typeof error.metadata?.denialSource === 'string') {
    details.push({ code: String(error.metadata.denialSource), message: 'Denial boundary' });
  }
  if (error.metadata?.metaErrorCode !== undefined) {
    details.push({ code: String(error.metadata.metaErrorCode), message: 'Meta Graph API error code' });
  }
  if (typeof error.metadata?.metaFbtraceId === 'string') {
    details.push({ code: error.metadata.metaFbtraceId, message: 'Meta fbtrace_id' });
  }
  return {
    code,
    message: text,
    details,
  };
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function fromApi(response: APIGatewayProxyResult): HttpResponse {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers ?? {})) {
    if (value !== undefined && value !== false) headers[key] = String(value);
  }
  return { statusCode: response.statusCode, body: response.body, headers };
}
