import { createHmac, timingSafeEqual } from 'node:crypto';
import { createChildLogger, createLogger } from '@api-hub/observability';
import { ChannelError, CHANNEL_ERROR_CODE } from '../errors/channel-error';
import { recordMetric, WHATSAPP_METRIC } from '../infra/metrics';
import { IncomingMessage, SendMessageRequest, StatusError, StatusEvent, WhatsAppWebhookPayload } from '../types/whatsapp';
import type { MetaTemplateComponent } from '../templates/types';

const logger = createChildLogger(createLogger({ service: 'whatsapp-channel-service', redactPII: true }), {
  component: 'meta-whatsapp',
});

export interface MetaClientConfig {
  apiVersion: string;
  phoneNumberId: string;
  businessAccountId: string;
  accessToken: string;
  appSecret?: string;
  verifyToken: string;
  timeoutMs: number;
  /** Bounded retries for 429 and 5xx. Timeouts are never retried. */
  maxSendAttempts?: number;
  retryDelayMs?: number;
}

export interface ReplyButton {
  id: string;
  title: string;
}

export interface ListRow {
  id: string;
  title: string;
  description?: string;
}

export interface MetaMessageTemplate {
  id: string;
  name: string;
  status: string;
  category?: string;
  language: string;
  parameterFormat?: string;
  components: unknown[];
}

export class MetaWhatsAppProvider {
  private readonly baseUrl: string;

  constructor(
    private readonly config: MetaClientConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = `https://graph.facebook.com/${config.apiVersion}`;
  }

  verifyWebhook(mode: string | undefined, token: string | undefined, challenge: string | undefined): string | null {
    if (!this.config.verifyToken) return null;
    if (mode === 'subscribe' && token === this.config.verifyToken && challenge) return challenge;
    return null;
  }

  verifySignature(rawBody: string, signatureHeader: string | undefined): boolean {
    const appSecret = this.config.appSecret;
    if (!appSecret) {
      logger.warn({ event: 'whatsapp_app_secret_missing' });
      return false;
    }
    if (!signatureHeader?.startsWith('sha256=')) return false;
    const provided = signatureHeader.slice('sha256='.length);
    if (!/^[0-9a-f]+$/i.test(provided) || provided.length % 2 !== 0) return false;
    const actual = Buffer.from(provided, 'hex');
    const expected = createHmac('sha256', appSecret).update(rawBody, 'utf8').digest();
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  }

  parseMessages(payload: WhatsAppWebhookPayload): IncomingMessage[] {
    const result: IncomingMessage[] = [];
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const message of change.value?.messages ?? []) {
          result.push(this.parseMessage(message));
        }
      }
    }
    return result.filter((message) => message.messageId && message.from);
  }

  parseStatuses(payload: WhatsAppWebhookPayload): StatusEvent[] {
    const result: StatusEvent[] = [];
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const status of change.value?.statuses ?? []) {
          const id = typeof status.id === 'string' ? status.id : '';
          const state = typeof status.status === 'string' ? status.status : 'unknown';
          if (!id) continue;
          result.push({
            eventId: `${id}:${state}:${typeof status.timestamp === 'string' ? status.timestamp : ''}`,
            messageId: id,
            status: state,
            recipientId: typeof status.recipient_id === 'string' ? status.recipient_id : undefined,
            timestamp: typeof status.timestamp === 'string' ? status.timestamp : undefined,
            errors: parseStatusErrors(status.errors),
          });
        }
      }
    }
    return result;
  }

  async text(to: string, text: string): Promise<void> {
    await this.sendText(to, text);
  }

  async sendText(to: string, text: string): Promise<{ messageId: string }> {
    const payload = await this.deliver({ to, type: 'text', text: text.slice(0, 4096) });
    const messageId = readMessageId(payload);
    if (!messageId) {
      throw new ChannelError(CHANNEL_ERROR_CODE.META_API_ERROR, 'Meta WhatsApp API did not return a message id');
    }
    return { messageId };
  }

  async buttons(to: string, body: string, buttons: ReplyButton[]): Promise<void> {
    await this.deliver({
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body.slice(0, 1024) },
        action: {
          buttons: buttons.slice(0, 3).map((button) => ({
            type: 'reply',
            reply: { id: button.id.slice(0, 256), title: button.title.slice(0, 20) },
          })),
        },
      },
    });
  }

  async list(to: string, body: string, buttonText: string, rows: ListRow[]): Promise<void> {
    if (rows.length === 0) {
      throw new ChannelError(CHANNEL_ERROR_CODE.VALIDATION_ERROR, 'Cannot send an empty WhatsApp list');
    }
    await this.deliver({
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: body.slice(0, 1024) },
        action: {
          button: buttonText.slice(0, 20),
          sections: [{
            title: 'Options',
            rows: rows.slice(0, 10).map((row) => ({
              id: row.id.slice(0, 200),
              title: row.title.slice(0, 24),
              description: row.description?.slice(0, 72),
            })),
          }],
        },
      },
    });
  }

  async template(
    to: string,
    name: string,
    language: string,
    parameters: Array<{ type: 'text'; text: string }>,
  ): Promise<{ messageId: string }> {
    return this.sendTemplate(to, name, language, parameters.length ? [{ type: 'body', parameters }] : []);
  }

  async sendTemplate(
    to: string,
    name: string,
    language: string,
    components: MetaTemplateComponent[] = [],
  ): Promise<{ messageId: string }> {
    const template: Record<string, unknown> = {
      name,
      language: { code: language },
    };
    if (components.length > 0) template.components = components;
    logger.info({
      event: 'meta_template_send',
      outboundMetaTemplateName: name,
      language,
      parameterCount: components.find((component) => component.type === 'body')?.parameters?.length ?? 0,
    });
    const payload = await this.deliver({
      to,
      type: 'template',
      template,
    });
    const messageId = readMessageId(payload);
    if (!messageId) {
      throw new ChannelError(CHANNEL_ERROR_CODE.META_API_ERROR, 'Meta WhatsApp API did not return a message id');
    }
    return { messageId };
  }

  async markRead(messageId: string): Promise<void> {
    await this.post({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
    });
  }

  async listMessageTemplates(name?: string): Promise<MetaMessageTemplate[]> {
    this.assertReady();
    if (!this.config.businessAccountId.trim()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING, 'WhatsApp business account id is not configured', {
        metadata: { field: 'WHATSAPP_BUSINESS_ACCOUNT_ID' },
      });
    }
    const fields = 'id,name,status,category,language,components,parameter_format';
    const query = new URLSearchParams({ fields, limit: '100' });
    if (name?.trim()) query.set('name', name.trim());
    let url: string | undefined = `${this.baseUrl}/${this.config.businessAccountId}/message_templates?${query.toString()}`;
    const templates: MetaMessageTemplate[] = [];
    for (let page = 0; url && page < 20; page += 1) {
      const payload = await this.getJson(url, `/${this.config.apiVersion}/${this.config.businessAccountId}/message_templates`);
      const data = Array.isArray(payload.data) ? payload.data : [];
      for (const entry of data) {
        const parsed = parseMessageTemplate(entry);
        if (parsed) templates.push(parsed);
      }
      const paging = payload.paging && typeof payload.paging === 'object' && !Array.isArray(payload.paging)
        ? payload.paging as { next?: unknown }
        : undefined;
      url = typeof paging?.next === 'string' && paging.next.trim() ? paging.next : undefined;
    }
    return templates;
  }

  private async deliver(request: SendMessageRequest): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: request.to,
      type: request.type,
    };
    if (request.type === 'text') body.text = { preview_url: false, body: request.text ?? '' };
    if (request.type === 'interactive') body.interactive = request.interactive;
    if (request.type === 'template') body.template = request.template;
    const payload = await this.post(body);
    if (readMessageId(payload)) recordMetric(WHATSAPP_METRIC.MESSAGES_SENT);
    return payload;
  }

  private assertReady(): void {
    if (!this.config.accessToken.trim()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING, 'WhatsApp access token is not configured', {
        metadata: { field: 'WHATSAPP_ACCESS_TOKEN' },
      });
    }
    if (!this.config.phoneNumberId.trim()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING, 'WhatsApp phone number id is not configured', {
        metadata: { field: 'WHATSAPP_PHONE_NUMBER_ID' },
      });
    }
    if (!this.config.apiVersion.trim()) {
      throw new ChannelError(CHANNEL_ERROR_CODE.WHATSAPP_CONFIG_MISSING, 'WhatsApp API version is not configured', {
        metadata: { field: 'WHATSAPP_API_VERSION' },
      });
    }
  }

  private redact(value: string): string {
    let text = value.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
    const token = this.config.accessToken;
    if (token) text = text.split(token).join('[REDACTED]');
    return text.slice(0, 300);
  }

  private async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.assertReady();
    const attempts = Math.max(1, this.config.maxSendAttempts ?? 3);
    let lastError: ChannelError | undefined;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await this.postOnce(body);
      } catch (error) {
        if (!(error instanceof ChannelError) || !error.retryable || attempt === attempts) throw error;
        lastError = error;
        const delay = (this.config.retryDelayMs ?? 250) * 2 ** (attempt - 1);
        const jitter = Math.floor(Math.random() * Math.max(1, delay / 4));
        await new Promise((resolve) => setTimeout(resolve, delay + jitter));
      }
    }
    throw lastError ?? new ChannelError(CHANNEL_ERROR_CODE.META_API_ERROR, 'Meta WhatsApp API request failed');
  }

  private async postOnce(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/${this.config.phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      recordMetric(WHATSAPP_METRIC.META_API_FAILED);
      const name = error instanceof Error ? error.name : 'Error';
      logger.error({ event: 'meta_api_failed', errorName: name });
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new ChannelError(CHANNEL_ERROR_CODE.TIMEOUT, 'Meta WhatsApp API timed out', {
          retryable: false,
          metadata: { ambiguous: true },
        });
      }
      throw new ChannelError(CHANNEL_ERROR_CODE.META_API_ERROR, 'Meta WhatsApp API request failed', {
        retryable: false,
        metadata: { ambiguous: true },
      });
    }

    const raw = await readBody(response);
    if (!response.ok) {
      recordMetric(WHATSAPP_METRIC.META_API_FAILED);
      const metaError = readMetaError(raw);
      const permanentAuth = isMetaAuthError(response.status, metaError.code);
      const retryable = !permanentAuth && (response.status === 429 || response.status >= 500);
      const rateLimited = response.status === 429 || metaError.code === 4 || metaError.code === 80007 || metaError.code === 130429;
      logger.error({
        event: 'meta_api_failed',
        status: response.status,
        retryable,
        denialSource: 'metaGraphApi',
        graphPath: `/${this.config.apiVersion}/${this.config.phoneNumberId}/messages`,
        metaErrorCode: metaError.code,
        metaErrorSubcode: metaError.errorSubcode,
        metaErrorType: metaError.type,
        metaFbtraceId: metaError.fbtraceId,
        metaErrorMessage: metaError.message ? this.redact(metaError.message) : undefined,
        metaErrorDetails: metaError.details ? this.redact(metaError.details) : undefined,
      });
      if (response.status === 401 || metaError.code === 190 || metaError.code === 0) {
        throw new ChannelError(CHANNEL_ERROR_CODE.AUTHENTICATION_ERROR, 'Meta WhatsApp API rejected the request', {
          metadata: {
            denialSource: 'metaGraphApi',
            status: response.status,
            metaErrorCode: metaError.code,
            metaFbtraceId: metaError.fbtraceId,
          },
        });
      }
      if (response.status === 403 || metaError.code === 10 || metaError.code === 3) {
        throw new ChannelError(CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR, 'Meta WhatsApp API rejected the request', {
          metadata: {
            denialSource: 'metaGraphApi',
            status: response.status,
            metaErrorCode: metaError.code,
            metaFbtraceId: metaError.fbtraceId,
          },
        });
      }
      throw new ChannelError(
        CHANNEL_ERROR_CODE.META_API_ERROR,
        metaError.message ? this.redact(metaError.message) : `Meta WhatsApp API failed with status ${response.status}`,
        {
          retryable: retryable || rateLimited,
          metadata: {
            denialSource: 'metaGraphApi',
            status: response.status,
            metaErrorCode: metaError.code,
            metaFbtraceId: metaError.fbtraceId,
            rateLimited,
          },
        },
      );
    }

    const payload = parseJsonObject(raw);
    logger.info({
      event: 'meta_api_response',
      status: response.status,
      messageId: readMessageId(payload) || undefined,
    });
    return payload;
  }

  private async getJson(url: string, graphPath: string): Promise<Record<string, unknown>> {
    this.assertReady();
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.config.accessToken}` },
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      recordMetric(WHATSAPP_METRIC.META_API_FAILED);
      const name = error instanceof Error ? error.name : 'Error';
      logger.error({ event: 'meta_api_failed', errorName: name, graphPath });
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new ChannelError(CHANNEL_ERROR_CODE.TIMEOUT, 'Meta WhatsApp API timed out', { retryable: false });
      }
      throw new ChannelError(CHANNEL_ERROR_CODE.META_API_ERROR, 'Meta WhatsApp API request failed', { retryable: true });
    }

    const raw = await readBody(response);
    if (!response.ok) {
      recordMetric(WHATSAPP_METRIC.META_API_FAILED);
      const metaError = readMetaError(raw);
      logger.error({
        event: 'meta_template_list_failed',
        status: response.status,
        denialSource: 'metaGraphApi',
        graphPath,
        metaErrorCode: metaError.code,
        metaFbtraceId: metaError.fbtraceId,
        metaErrorMessage: metaError.message ? this.redact(metaError.message) : undefined,
      });
      if (response.status === 401 || metaError.code === 190 || metaError.code === 0) {
        throw new ChannelError(CHANNEL_ERROR_CODE.AUTHENTICATION_ERROR, 'Meta WhatsApp API rejected the request', {
          metadata: {
            denialSource: 'metaGraphApi',
            status: response.status,
            metaErrorCode: metaError.code,
            metaFbtraceId: metaError.fbtraceId,
          },
        });
      }
      if (response.status === 403 || metaError.code === 10 || metaError.code === 3) {
        throw new ChannelError(CHANNEL_ERROR_CODE.AUTHORIZATION_ERROR, 'Meta WhatsApp API rejected the request', {
          metadata: {
            denialSource: 'metaGraphApi',
            status: response.status,
            metaErrorCode: metaError.code,
            metaFbtraceId: metaError.fbtraceId,
          },
        });
      }
      throw new ChannelError(
        CHANNEL_ERROR_CODE.META_API_ERROR,
        metaError.message ? this.redact(metaError.message) : `Meta WhatsApp API failed with status ${response.status}`,
        {
          retryable: response.status === 429 || response.status >= 500,
          metadata: {
            denialSource: 'metaGraphApi',
            status: response.status,
            metaErrorCode: metaError.code,
            metaFbtraceId: metaError.fbtraceId,
            rateLimited: response.status === 429,
          },
        },
      );
    }
    return parseJsonObject(raw);
  }

  private parseMessage(message: Record<string, unknown>): IncomingMessage {
    const type = typeof message.type === 'string' ? message.type : 'unknown';
    const base = {
      messageId: typeof message.id === 'string' ? message.id : '',
      from: typeof message.from === 'string' ? message.from : '',
      timestamp: typeof message.timestamp === 'string' ? message.timestamp : undefined,
    };
    if (type === 'text') {
      const text = message.text as { body?: string } | undefined;
      return { ...base, type: 'text', text: text?.body };
    }
    if (type === 'interactive') {
      const interactive = message.interactive as {
        button_reply?: { id?: string; title?: string };
        list_reply?: { id?: string; title?: string };
      } | undefined;
      return {
        ...base,
        type: 'interactive',
        interactiveId: interactive?.button_reply?.id ?? interactive?.list_reply?.id,
        interactiveTitle: interactive?.button_reply?.title ?? interactive?.list_reply?.title,
      };
    }
    if (type === 'button') {
      const button = message.button as { payload?: string; text?: string } | undefined;
      return { ...base, type: 'button', interactiveId: button?.payload, interactiveTitle: button?.text };
    }
    return { ...base, type: type === 'image' ? 'image' : 'unknown' };
  }
}

async function readBody(response: Response): Promise<string> {
  if (typeof response.text !== 'function') return '';
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readMessageId(payload: Record<string, unknown>): string {
  const messages = payload.messages;
  if (!Array.isArray(messages)) return '';
  const first = messages[0];
  if (!first || typeof first !== 'object') return '';
  const id = (first as { id?: unknown }).id;
  return typeof id === 'string' ? id : '';
}

function readMetaError(raw: string): {
  code?: number | string;
  errorSubcode?: number | string;
  type?: string;
  message?: string;
  details?: string;
  fbtraceId?: string;
} {
  const payload = parseJsonObject(raw);
  const error = payload.error;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return {};
  const record = error as {
    code?: unknown;
    error_subcode?: unknown;
    type?: unknown;
    message?: unknown;
    fbtrace_id?: unknown;
    error_data?: { details?: unknown };
  };
  const details = record.error_data?.details;
  return {
    code: typeof record.code === 'number' || typeof record.code === 'string' ? record.code : undefined,
    errorSubcode: typeof record.error_subcode === 'number' || typeof record.error_subcode === 'string'
      ? record.error_subcode
      : undefined,
    type: typeof record.type === 'string' ? record.type : undefined,
    message: typeof record.message === 'string' ? record.message : undefined,
    details: typeof details === 'string' ? details : undefined,
    fbtraceId: typeof record.fbtrace_id === 'string' ? record.fbtrace_id : undefined,
  };
}

function parseStatusErrors(value: unknown): StatusError[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const errors: StatusError[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const details = record.error_data && typeof record.error_data === 'object' && !Array.isArray(record.error_data)
      ? (record.error_data as Record<string, unknown>).details
      : undefined;
    errors.push({
      code: typeof record.code === 'number' || typeof record.code === 'string' ? record.code : undefined,
      title: typeof record.title === 'string' ? record.title : undefined,
      message: typeof record.message === 'string' ? record.message : undefined,
      details: typeof details === 'string' ? details : undefined,
    });
  }
  return errors.length > 0 ? errors : undefined;
}

function isMetaAuthError(status: number, code: number | string | undefined): boolean {
  if (status === 401 || status === 403) return true;
  return code === 0 || code === 3 || code === 10 || code === 190;
}

function parseMessageTemplate(value: unknown): MetaMessageTemplate | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  const language = typeof record.language === 'string' ? record.language.trim() : '';
  if (!name || !language) return undefined;
  return {
    id: typeof record.id === 'string' ? record.id : String(record.id ?? ''),
    name,
    status: typeof record.status === 'string' ? record.status : 'UNKNOWN',
    category: typeof record.category === 'string' ? record.category : undefined,
    language,
    parameterFormat: typeof record.parameter_format === 'string' ? record.parameter_format : undefined,
    components: Array.isArray(record.components) ? record.components : [],
  };
}
