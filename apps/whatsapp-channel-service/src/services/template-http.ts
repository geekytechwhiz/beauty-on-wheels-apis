import { createChildLogger, createLogger } from '@api-hub/observability';
import { ApiResponse } from '@api-hub/utils';
import { ChannelError, CHANNEL_ERROR_CODE, isChannelError } from '../errors/channel-error';
import { TemplateCatalog } from '../templates/catalog';
import { HttpRequest, HttpResponse } from './webhook-http';
import { assertCallerAuthorized, fromApi, normalizeError, toErrorResponse } from './message-http';

const logger = createChildLogger(createLogger({ service: 'whatsapp-channel-service', redactPII: true }), {
  component: 'whatsapp-templates-http',
});

export function isTemplateInventoryRequest(request: Pick<HttpRequest, 'method' | 'path'>): boolean {
  return request.method === 'GET' && /\/whatsapp\/templates(?:\/|$)/.test(request.path);
}

export async function handleTemplateInventoryRequest(
  request: HttpRequest,
  catalogFactory: () => Promise<TemplateCatalog>,
): Promise<HttpResponse> {
  const correlationId = header(request.headers, 'x-correlation-id') || `corr-${Date.now()}`;
  logger.info({
    event: 'whatsapp_template_inventory_requested',
    correlationId,
    method: request.method,
    path: request.path,
  });

  try {
    assertCallerAuthorized(request.headers);
    const catalog = await catalogFactory();
    const refresh = request.query.refresh === 'true';
    const name = templateNameFromRequest(request);
    if (name) {
      const language = request.query.language?.trim() || request.query.languageCode?.trim();
      const template = await catalog.get(name, language, refresh);
      if (!template) {
        throw new ChannelError(CHANNEL_ERROR_CODE.NOT_FOUND, 'Meta template was not found on the configured WhatsApp Business Account', {
          metadata: { field: 'templateName' },
        });
      }
      return fromApi(ApiResponse.ok(
        template,
        { title: 'OK', description: 'WhatsApp template details', severity: 'SUCCESS' },
        { correlationId },
      ));
    }
    const templates = await catalog.list(refresh);
    return fromApi(ApiResponse.ok(
      { templates, count: templates.length },
      { title: 'OK', description: 'WhatsApp templates available on the configured account', severity: 'SUCCESS' },
      { correlationId },
    ));
  } catch (error) {
    const channel = isChannelError(error) ? error : normalizeError(error);
    logger.error({
      event: 'whatsapp_template_inventory_failed',
      correlationId,
      code: channel.code,
      metaErrorCode: channel.metadata?.metaErrorCode,
    });
    return fromApi(toErrorResponse(channel, correlationId));
  }
}

function templateNameFromRequest(request: HttpRequest): string | undefined {
  const fromPath = request.pathParameters?.templateName?.trim() || request.pathParameters?.name?.trim();
  if (fromPath) return decodeURIComponent(fromPath);
  const match = request.path.match(/\/whatsapp\/templates\/([^/]+)$/);
  if (match?.[1]) return decodeURIComponent(match[1]);
  const queryName = request.query.name?.trim() || request.query.templateName?.trim();
  return queryName || undefined;
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}
