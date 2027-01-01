import { timingSafeEqual } from 'node:crypto';
import { APIGatewayProxyResult } from 'aws-lambda';
import { createChildLogger, createLogger } from '@api-hub/observability';
import { ApiResponse, ErrorBody } from '@api-hub/utils';
import { loadConfig } from '../config/env';
import { ChannelError, CHANNEL_ERROR_CODE, isChannelError } from '../errors/channel-error';
import { HttpRequest, HttpResponse } from './webhook-http';
import { isTemplateKey, resolveTemplateKey, TEMPLATE_REGISTRY } from '../templates/registry';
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
    logger.info({
      event: 'whatsapp_send_template_requested',
      correlationId,
      requestedTemplateName: typeof command.templateName === 'string' ? command.templateName : undefined,
      requestedTemplateKey: typeof command.templateKey === 'string' ? command.templateKey : undefined,
      notificationType: typeof command.notificationType === 'string' ? command.notificationType : undefined,
    });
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
        templateName: result.templateName,
        sendMode: result.sendMode,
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
      error: channel,
      field: typeof channel.metadata?.field === 'string' ? channel.metadata.field : undefined,
      denialSource: channel.metadata?.denialSource,
      metaErrorCode: channel.metadata?.metaErrorCode,
      metaFbtraceId: channel.metadata?.metaFbtraceId,
    });
    return fromApi(toErrorResponse(channel, correlationId));
  }
}

export function assertCallerAuthorized(headers: Record<string, string | undefined>): void {
  let expected: string | undefined;
  try {
    expected = loadConfig().serviceAuthToken || process.env.INTERNAL_SERVICE_TOKEN?.trim() || undefined;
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
  const metaTemplate = readMetaTemplate(record);
  const resolved = resolveRequestedTemplate(record, metaTemplate);
  const templateKey = resolved.templateKey;
  const templateName = resolved.templateName;
  const locale = record.locale ?? record.languageCode ?? metaTemplate?.locale;
  const parameters = record.parameters ?? metaTemplate?.parameters;
  const components = record.components ?? metaTemplate?.components;

  if (isMetaTemplateIntent(record) && !templateKey && !templateName) {
    throw new ChannelError(
      CHANNEL_ERROR_CODE.VALIDATION_ERROR,
      'template.name is required for template messages (or provide templateKey)',
      { metadata: { field: 'template.name' } },
    );
  }

  return {
    to: record.to,
    message: record.message,
    purpose: record.purpose,
    templateKey,
    notificationType: record.notificationType,
    templateName,
    locale,
    languageCode: record.languageCode ?? locale,
    parameters,
    components,
    context: record.context,
    correlationId: record.correlationId ?? correlationId,
    idempotencyKey: record.idempotencyKey ?? idempotencyHeader,
    originalNotificationType: record.originalNotificationType,
    originalTemplateName: record.originalTemplateName,
    integrationTestMode: record.integrationTestMode,
    ruleCode: record.ruleCode,
    businessEntityId: record.businessEntityId,
  };
}

function isMetaTemplateIntent(record: Record<string, unknown>): boolean {
  if (record.type === 'template') return true;
  return record.template !== undefined && record.template !== null;
}

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/**
 * Explicit Meta template identifiers win over a leftover registry templateKey.
 * Notification type remains the registry path when no Meta name was requested.
 */
function resolveRequestedTemplate(
  record: Record<string, unknown>,
  metaTemplate: ReturnType<typeof readMetaTemplate>,
): { templateKey?: unknown; templateName?: unknown } {
  const explicitName = optionalTrimmed(record.templateName) ?? optionalTrimmed(metaTemplate?.requestedName);
  if (explicitName) {
    const resolvedKey = resolveTemplateKey(explicitName);
    if (resolvedKey) {
      return { templateKey: resolvedKey, templateName: explicitName };
    }
    return { templateKey: undefined, templateName: explicitName };
  }
  return {
    templateKey: record.templateKey ?? record.notificationType ?? metaTemplate?.templateKey,
    templateName: record.templateName ?? metaTemplate?.templateName,
  };
}

function readMetaTemplate(record: Record<string, unknown>): {
  requestedName?: string;
  templateKey?: string;
  templateName?: string;
  locale?: string;
  parameters?: Record<string, string>;
  components?: unknown;
} | undefined {
  if (!isMetaTemplateIntent(record)) return undefined;
  const template = record.template;
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    return {};
  }
  const body = template as Record<string, unknown>;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const resolved = name ? resolveTemplateKey(name) : undefined;
  const templateKey = resolved;
  const templateName = name && !resolved ? name : undefined;
  const language = body.language;
  let locale: string | undefined;
  if (typeof language === 'string' && language.trim()) {
    locale = language.trim();
  } else if (language && typeof language === 'object' && !Array.isArray(language)) {
    const code = (language as Record<string, unknown>).code;
    if (typeof code === 'string' && code.trim()) locale = code.trim();
  }
  const parameters = resolved ? readMetaTemplateParameters(body.components, templateKey) : undefined;
  return {
    requestedName: name || undefined,
    templateKey,
    templateName,
    locale,
    parameters,
    components: resolved ? undefined : body.components,
  };
}

function readMetaTemplateParameters(
  components: unknown,
  templateKey: string | undefined,
): Record<string, string> | undefined {
  if (!Array.isArray(components)) return undefined;
  const body = components.find((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    return (entry as Record<string, unknown>).type === 'body';
  }) as Record<string, unknown> | undefined;
  if (!body || !Array.isArray(body.parameters)) return undefined;

  const texts: Array<{ name?: string; text: string }> = [];
  for (const entry of body.parameters) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const param = entry as Record<string, unknown>;
    if (typeof param.text !== 'string') continue;
    const name = typeof param.parameter_name === 'string' && param.parameter_name.trim()
      ? param.parameter_name.trim()
      : undefined;
    texts.push({ name, text: param.text });
  }
  if (texts.length === 0) return undefined;

  const parameters: Record<string, string> = {};
  const requiredNames = templateKey && isTemplateKey(templateKey)
    ? TEMPLATE_REGISTRY[templateKey].requiredVariables
    : [];

  texts.forEach((entry, index) => {
    const key = entry.name ?? requiredNames[index];
    if (key) parameters[key] = entry.text;
  });
  return Object.keys(parameters).length > 0 ? parameters : undefined;
}

export function normalizeError(error: unknown): ChannelError {
  if (isChannelError(error)) return error;
  const name = error instanceof Error ? error.name : '';
  const text = error instanceof Error ? error.message : '';
  if (
    /not authorized to perform: secretsmanager:getsecretvalue/i.test(text)
    || ((name === 'AccessDeniedException' || name === 'AccessDenied') && /secretsmanager/i.test(text))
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
  if (
    /not authorized to perform: dynamodb:/i.test(text)
    || ((name === 'AccessDeniedException' || name === 'AccessDenied') && /dynamodb/i.test(text))
  ) {
    return new ChannelError(
      CHANNEL_ERROR_CODE.WHATSAPP_SEND_FAILED,
      'Cannot persist WhatsApp delivery state in DynamoDB (access denied). Grant dynamodb:GetItem/PutItem on WHATSAPP_CONVERSATION_TABLE, or run serverless-offline so the local in-memory store is used.',
      {
        metadata: {
          field: 'WHATSAPP_CONVERSATION_TABLE',
          denialSource: 'awsDynamoDb',
          errorName: name || 'AccessDenied',
        },
      },
    );
  }
  if (
    name === 'ZodError'
    || /Invalid WhatsApp channel configuration/i.test(text)
    || /WHATSAPP_(ACCESS_TOKEN|TOKEN|PHONE_NUMBER_ID|API_VERSION|SECRET_NAME|MODE)|missing required fields/i.test(text)
  ) {
    return new ChannelError(
      CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING,
      text.startsWith('Invalid WhatsApp channel configuration')
        ? text
        : 'WhatsApp configuration is incomplete',
      {
        metadata: {
          denialSource: 'channelConfig',
          errorName: name || 'ConfigError',
        },
      },
    );
  }
  logger.error({
    event: 'whatsapp_send_unexpected',
    errorName: name || 'Error',
    errorMessage: text || undefined,
  });
  return new ChannelError(CHANNEL_ERROR_CODE.WHATSAPP_SEND_FAILED, SEND_FAILED_MESSAGE);
}

export function toErrorResponse(error: ChannelError, correlationId: string): APIGatewayProxyResult {
  const field = typeof error.metadata?.field === 'string' ? error.metadata.field : undefined;
  const mapped = publicError(error);
  const message = { title: 'Error', description: mapped.message, severity: 'ERROR' as const };
  const body = errorBody(mapped.code, mapped.message, field, error);
  const options = { correlationId };
  if (mapped.statusCode === 400) return ApiResponse.badRequest(message, options, body);
  if (mapped.statusCode === 401) return ApiResponse.unauthorized(message, options, body);
  if (mapped.statusCode === 403) return ApiResponse.forbidden(message, options, body);
  if (mapped.statusCode === 404) return ApiResponse.notFound(message, options, body);
  if (mapped.statusCode === 500) return ApiResponse.internalServerError(message, options, body);
  return ApiResponse.error(mapped.statusCode, message, options, body);
}

function publicError(error: ChannelError): { statusCode: number; code: string; message: string } {
  switch (error.code) {
    case CHANNEL_ERROR_CODE.VALIDATION_ERROR:
      return { statusCode: 400, code: CHANNEL_ERROR_CODE.VALIDATION_ERROR, message: error.message };
    case CHANNEL_ERROR_CODE.NOT_FOUND:
      return { statusCode: 404, code: CHANNEL_ERROR_CODE.NOT_FOUND, message: error.message };
    case CHANNEL_ERROR_CODE.CONFLICT:
      return { statusCode: 409, code: CHANNEL_ERROR_CODE.CONFLICT, message: error.message };
    case CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING:
      return { statusCode: 500, code: CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING, message: error.message };
    case CHANNEL_ERROR_CODE.AUTHENTICATION_ERROR:
      if (error.metadata?.denialSource === 'serviceAuthToken') {
        return { statusCode: 401, code: CHANNEL_ERROR_CODE.AUTHENTICATION_ERROR, message: 'Caller is not authorized' };
      }
      return { statusCode: 401, code: 'WHATSAPP_AUTH_FAILED', message: SEND_FAILED_MESSAGE };
    case CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR:
      return { statusCode: 403, code: 'WHATSAPP_AUTH_FAILED', message: error.message.includes('consent') || error.message.includes('allowlist') ? error.message : SEND_FAILED_MESSAGE };
    case CHANNEL_ERROR_CODE.TIMEOUT:
      return { statusCode: 504, code: 'WHATSAPP_SEND_FAILED', message: SEND_FAILED_MESSAGE };
    case CHANNEL_ERROR_CODE.META_API_ERROR: {
      const providerStatus = typeof error.metadata?.status === 'number' ? error.metadata.status : 502;
      const statusCode = error.metadata?.rateLimited === true ? 429 : providerStatus >= 400 && providerStatus < 500 ? 400 : 502;
      return { statusCode, code: CHANNEL_ERROR_CODE.META_API_ERROR, message: error.message };
    }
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

export function fromApi(response: APIGatewayProxyResult): HttpResponse {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.headers ?? {})) {
    if (value !== undefined && value !== false) headers[key] = String(value);
  }
  return { statusCode: response.statusCode, body: response.body, headers };
}
