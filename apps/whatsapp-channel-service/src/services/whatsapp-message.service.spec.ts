import { StructuredLogger } from '@api-hub/observability';
import { resetConfigForTests } from '../config/env';
import { MetaWhatsAppProvider, MetaClientConfig } from '../providers/meta-whatsapp.provider';
import { InMemoryConversationStore } from '../repositories/conversation.repository';
import { TEMPLATE_KEY } from '../templates/registry';
import { handleDeliveryStatusRequest } from './delivery-http';
import { handleSendMessageRequest } from './message-http';
import { OutboundMessageService } from './outbound-message.service';
import { handleTemplateInventoryRequest } from './template-http';
import { WhatsAppMessageService } from './whatsapp-message.service';
import { TemplateCatalog } from '../templates/catalog';

const ACCESS_TOKEN = 'test-access-token-value';
const PHONE_NUMBER_ID = '1431657753354506';
const RECIPIENT = '919876543210';

function metaConfig(overrides: Partial<MetaClientConfig> = {}): MetaClientConfig {
  return {
    apiVersion: 'v21.0',
    phoneNumberId: PHONE_NUMBER_ID,
    businessAccountId: 'waba-1',
    accessToken: ACCESS_TOKEN,
    verifyToken: 'verify',
    timeoutMs: 1000,
    maxSendAttempts: 1,
    ...overrides,
  };
}

function graphResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function harness(
  fetchImpl: jest.Mock,
  options: {
    config?: MetaClientConfig;
    mode?: 'development' | 'production';
    testRecipients?: string[];
    allowSessionText?: boolean;
    store?: InMemoryConversationStore;
    withCatalog?: boolean;
  } = {},
) {
  const config = options.config ?? metaConfig();
  const store = options.store ?? new InMemoryConversationStore();
  const meta = new MetaWhatsAppProvider(config, fetchImpl as unknown as typeof fetch);
  const catalog = options.withCatalog ? new TemplateCatalog(meta, 60_000) : undefined;
  const outbound = new OutboundMessageService(meta, store, catalog);
  const service = new WhatsAppMessageService(meta, outbound, store, {
    mode: options.mode ?? 'development',
    testRecipients: options.testRecipients ?? [],
    allowSessionText: options.allowSessionText ?? true,
  });
  return {
    store,
    catalog,
    postMessage(body: unknown, headers: Record<string, string> = {}) {
      const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
      return handleSendMessageRequest({
        method: 'POST',
        path: '/dev/whatsapp/messages',
        rawBody,
        headers: { 'x-correlation-id': 'corr-test', ...headers },
        query: {},
      }, async () => service);
    },
    getTemplates(path = '/dev/whatsapp/templates', query: Record<string, string> = {}, headers: Record<string, string> = {}) {
      return handleTemplateInventoryRequest({
        method: 'GET',
        path,
        rawBody: '',
        headers: { 'x-correlation-id': 'corr-test', ...headers },
        query,
      }, async () => catalog ?? new TemplateCatalog(meta, 60_000));
    },
    getDelivery(notificationId: string, headers: Record<string, string> = {}) {
      return handleDeliveryStatusRequest({
        method: 'GET',
        path: `/dev/whatsapp/messages/${notificationId}`,
        rawBody: '',
        headers: { 'x-correlation-id': 'corr-test', ...headers },
        query: {},
        pathParameters: { notificationId },
      }, async () => service);
    },
  };
}

describe('POST /whatsapp/messages', () => {
  const previousAuth = {
    INTERNAL_SERVICE_TOKEN: process.env.INTERNAL_SERVICE_TOKEN,
    SERVICE_AUTH_TOKEN: process.env.SERVICE_AUTH_TOKEN,
  };

  beforeEach(() => {
    delete process.env.INTERNAL_SERVICE_TOKEN;
    delete process.env.SERVICE_AUTH_TOKEN;
    resetConfigForTests();
  });

  afterEach(() => {
    if (previousAuth.INTERNAL_SERVICE_TOKEN === undefined) delete process.env.INTERNAL_SERVICE_TOKEN;
    else process.env.INTERNAL_SERVICE_TOKEN = previousAuth.INTERNAL_SERVICE_TOKEN;
    if (previousAuth.SERVICE_AUTH_TOKEN === undefined) delete process.env.SERVICE_AUTH_TOKEN;
    else process.env.SERVICE_AUTH_TOKEN = previousAuth.SERVICE_AUTH_TOKEN;
    resetConfigForTests();
    jest.restoreAllMocks();
  });

  it('sends a text message and returns the Meta message id', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messaging_product: 'whatsapp',
      messages: [{ id: 'wamid.abc' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      to: `+${RECIPIENT}`,
      message: '  Hello from Car Wash WhatsApp!  ',
    });
    const payload = JSON.parse(response.body) as {
      success: boolean;
      data: { messageId: string; to: string; notificationId: string; status: string };
    };

    expect(response.statusCode).toBe(200);
    expect(payload.success).toBe(true);
    expect(payload.data.messageId).toBe('wamid.abc');
    expect(payload.data.to).toBe(RECIPIENT);
    expect(payload.data.status).toBe('submitted');
    expect(payload.data.notificationId).toBeTruthy();

    const [url, init] = fetchImpl.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe(`https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`);
    expect(init.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(JSON.parse(init.body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: RECIPIENT,
      type: 'text',
      text: { preview_url: false, body: 'Hello from Car Wash WhatsApp!' },
    });
  });

  it('sends a registered utility template', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.tpl' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      purpose: 'utility',
      templateKey: TEMPLATE_KEY.BOOKING_CONFIRMATION,
      parameters: { bookingId: 'b1', date: '2026-01-01', amount: '499' },
      idempotencyKey: 'idem-1',
    });
    const payload = JSON.parse(response.body) as {
      data: { messageId: string; status: string; templateKey: string };
    };
    expect(response.statusCode).toBe(200);
    expect(payload.data).toMatchObject({
      messageId: 'wamid.tpl',
      status: 'submitted',
      templateKey: TEMPLATE_KEY.BOOKING_CONFIRMATION,
    });
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body).type).toBe('template');
  });

  it('accepts a Meta-style template payload without message text', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.hello' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      messaging_product: 'whatsapp',
      to: RECIPIENT,
      type: 'template',
      template: {
        name: 'hello_world',
        language: { code: 'en_US' },
      },
    });
    const payload = JSON.parse(response.body) as {
      data: { messageId: string; status: string; templateKey: string };
    };
    expect(response.statusCode).toBe(200);
    expect(payload.data).toMatchObject({
      messageId: 'wamid.hello',
      status: 'submitted',
      templateKey: TEMPLATE_KEY.HELLO_WORLD,
    });
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: RECIPIENT,
      type: 'template',
      template: {
        name: 'hello_world',
        language: { code: 'en_US' },
      },
    });
  });

  it('sends WASH_SCHEDULE_CONFIRMED using appointment_confirmed parameters', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.appt' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      notificationType: 'WASH_SCHEDULE_CONFIRMED',
      context: {
        customerName: 'Arun',
        formattedVisitDate: '01 January 2027',
        serviceName: 'Car wash schedule',
        confirmationNumber: 'plan-1',
        vehicleNumber: 'KL 07 AB 1234',
      },
    });
    const payload = JSON.parse(response.body) as { data: { messageId: string; templateKey: string } };
    expect(response.statusCode).toBe(200);
    expect(payload.data.messageId).toBe('wamid.appt');
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: RECIPIENT,
      type: 'template',
      template: {
        name: 'appointment_confirmed',
        language: { code: 'en_US' },
        components: [{
          type: 'body',
          parameters: [
            { type: 'text', text: 'Arun' },
            { type: 'text', text: '01 January 2027' },
            { type: 'text', text: 'Car wash schedule' },
            { type: 'text', text: 'plan-1' },
          ],
        }],
      },
    });
  });

  it('rejects an incorrect parameter count before calling Meta', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      notificationType: 'WASH_SCHEDULE_CONFIRMED',
      parameters: ['Arun', '01 January 2027'],
    });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error.message).toContain('requires 4 parameters');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends an unregistered Meta template without a local registry entry', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.direct' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      templateName: 'jaspers_market_plain_text_v1',
      languageCode: 'en_US',
    });
    const payload = JSON.parse(response.body) as { data: { messageId: string; sendMode: string; templateName: string } };
    expect(response.statusCode).toBe(200);
    expect(payload.data).toMatchObject({
      messageId: 'wamid.direct',
      sendMode: 'direct',
      templateName: 'jaspers_market_plain_text_v1',
    });
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: RECIPIENT,
      type: 'template',
      template: {
        name: 'jaspers_market_plain_text_v1',
        language: { code: 'en_US' },
      },
    });
  });

  it('sends a Meta-style payload for a template that is not in the business registry', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.meta' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      type: 'template',
      template: {
        name: 'carish_refund_completed',
        language: { code: 'en_US' },
        components: [{
          type: 'body',
          parameters: [
            { type: 'text', text: 'Arun' },
            { type: 'text', text: '299' },
            { type: 'text', text: '05 January 2027' },
            { type: 'text', text: 'REF10245' },
          ],
        }],
      },
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body).template.name).toBe('carish_refund_completed');
  });

  it.each([
    ['appointment_cancelled', ['Arun', 'Exterior Wash', '02 January 2027', '10:00 AM']],
    ['appointment_reschedule_1', ['Arun', '02 January 2027', '03 January 2027', '11:00 AM']],
    ['cancellation_confirmation', ['Arun', 'Exterior Wash']],
  ])('sends official Meta template %s without falling back to appointment_confirmed', async (templateName, parameters) => {
    const fetchImpl = jest.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/message_templates')) {
        return graphResponse(200, {
          data: [{
            id: templateName,
            name: templateName,
            status: 'APPROVED',
            language: 'en_US',
            category: 'UTILITY',
            components: [{ type: 'BODY', text: parameters.map((_, index) => `{{${index + 1}}}`).join(' ') }],
          }],
        });
      }
      return graphResponse(200, { messages: [{ id: `wamid.${templateName}` }] });
    });
    const response = await harness(fetchImpl, { withCatalog: true }).postMessage({
      to: RECIPIENT,
      templateName,
      languageCode: 'en_US',
      parameters,
    });
    const payload = JSON.parse(response.body) as { data: { templateKey: string; templateName: string; sendMode: string } };
    expect(response.statusCode).toBe(200);
    expect(payload.data).toMatchObject({ templateKey: templateName, templateName, sendMode: 'direct' });
    const sendCall = fetchImpl.mock.calls.find((call) => String(call[0]).includes('/messages')) as [string, { body: string }];
    expect(JSON.parse(sendCall[1].body).template.name).toBe(templateName);
  });

  it('does not let a leftover appointment_confirmed templateKey override template.name', async () => {
    const fetchImpl = jest.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/message_templates')) {
        return graphResponse(200, {
          data: [{
            id: 'cancellation_confirmation',
            name: 'cancellation_confirmation',
            status: 'APPROVED',
            language: 'en_US',
            category: 'UTILITY',
            components: [{ type: 'BODY', text: 'Hi {{1}}, {{2}}' }],
          }],
        });
      }
      return graphResponse(200, { messages: [{ id: 'wamid.cancel' }] });
    });
    const response = await harness(fetchImpl, { withCatalog: true }).postMessage({
      to: RECIPIENT,
      templateKey: 'appointment_confirmed',
      type: 'template',
      template: {
        name: 'cancellation_confirmation',
        language: { code: 'en_US' },
        components: [{
          type: 'body',
          parameters: [
            { type: 'text', text: 'Arun' },
            { type: 'text', text: 'Exterior Wash' },
          ],
        }],
      },
      locale: 'en_US',
      parameters: {
        customerName: 'Arun',
        formattedVisitDate: '02 January 2027',
        serviceName: 'Exterior Wash',
        confirmationNumber: 'CR10245',
      },
    });
    const payload = JSON.parse(response.body) as { data: { templateKey: string; templateName: string; sendMode: string } };
    expect(response.statusCode).toBe(200);
    expect(payload.data).toMatchObject({
      templateKey: 'cancellation_confirmation',
      templateName: 'cancellation_confirmation',
      sendMode: 'direct',
    });
    const sendCall = fetchImpl.mock.calls.find((call) => String(call[0]).includes('/messages')) as [string, { body: string }];
    expect(JSON.parse(sendCall[1].body).template.name).toBe('cancellation_confirmation');
  });

  it('does not reuse an idempotency key across different templates', async () => {
    const fetchImpl = jest.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/message_templates')) {
        return graphResponse(200, {
          data: [{
            id: 'cancellation_confirmation',
            name: 'cancellation_confirmation',
            status: 'APPROVED',
            language: 'en_US',
            category: 'UTILITY',
            components: [{ type: 'BODY', text: 'Hi {{1}}, {{2}}' }],
          }],
        });
      }
      return graphResponse(200, { messages: [{ id: 'wamid.idem-cross' }] });
    });
    const api = harness(fetchImpl, { withCatalog: true });
    const first = await api.postMessage({
      to: RECIPIENT,
      templateKey: 'appointment_confirmed',
      locale: 'en_US',
      parameters: {
        customerName: 'Arun',
        formattedVisitDate: '02 January 2027',
        serviceName: 'Exterior Wash',
        confirmationNumber: 'CR10245',
      },
      idempotencyKey: 'idem-cross-template',
    });
    const second = await api.postMessage({
      to: RECIPIENT,
      templateName: 'cancellation_confirmation',
      languageCode: 'en_US',
      parameters: ['Arun', 'Exterior Wash'],
      idempotencyKey: 'idem-cross-template',
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(409);
    expect(JSON.parse(second.body).error.code).toBe('CONFLICT');
    expect(fetchImpl.mock.calls.filter((call) => String(call[0]).includes('/messages'))).toHaveLength(1);
  });

  it('treats an unregistered lowercase templateKey as a direct Meta template name', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.key' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      templateKey: 'carish_wash_reminder',
      locale: 'en_US',
      parameters: ['Arun', '02 January 2027'],
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body).template).toMatchObject({
      name: 'carish_wash_reminder',
      language: { code: 'en_US' },
    });
  });

  it.each([
    'carish_wash_reminder',
    'carish_package_activated',
    'carish_wash_completed',
    'carish_wash_cancelled',
    'carish_wash_rescheduled',
    'carish_wash_delayed',
    'carish_customer_action_required',
    'carish_renewal_reminder',
    'carish_payment_failed',
    'carish_refund_completed',
  ])('sends approved Meta template %s through the generic sender', async (templateName) => {
    const fetchImpl = jest.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/message_templates')) {
        return graphResponse(200, {
          data: [{
            id: templateName,
            name: templateName,
            status: 'APPROVED',
            language: 'en_US',
            category: 'UTILITY',
            components: [{ type: 'BODY', text: 'Hello {{1}}' }],
          }],
        });
      }
      return graphResponse(200, { messages: [{ id: `wamid.${templateName}` }] });
    });
    const response = await harness(fetchImpl, { withCatalog: true }).postMessage({
      to: RECIPIENT,
      templateName,
      languageCode: 'en_US',
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'Arun' }] }],
    });
    expect(response.statusCode).toBe(200);
    const sendCall = fetchImpl.mock.calls.find((call) => String(call[0]).includes('/messages')) as [string, { body: string }];
    expect(JSON.parse(sendCall[1].body).template.name).toBe(templateName);
  });

  it('rejects an unknown internal notification key', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      notificationType: 'NOT_A_REAL_NOTIFICATION',
      context: { customerName: 'Arun' },
    });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error.message).toBe('Unknown template key: NOT_A_REAL_NOTIFICATION');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a Meta template that is absent from the WABA inventory', async () => {
    const fetchImpl = jest.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/message_templates')) {
        return graphResponse(200, { data: [{ id: '1', name: 'hello_world', status: 'APPROVED', language: 'en_US', components: [] }] });
      }
      return graphResponse(200, { messages: [{ id: 'wamid.should-not-send' }] });
    });
    const response = await harness(fetchImpl, { withCatalog: true }).postMessage({
      to: RECIPIENT,
      templateName: 'does_not_exist',
      languageCode: 'en_US',
    });
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body).error.code).toBe('NOT_FOUND');
    expect(JSON.parse(response.body).error.message).toContain('does_not_exist');
    expect(fetchImpl.mock.calls.every((call) => String(call[0]).includes('/message_templates'))).toBe(true);
  });

  it('rejects an unapproved Meta template before send', async () => {
    const fetchImpl = jest.fn().mockImplementation(async (url: string) => {
      if (String(url).includes('/message_templates')) {
        return graphResponse(200, {
          data: [{
            id: '2',
            name: 'appointment_confirmation_v1',
            status: 'PENDING',
            language: 'en_US',
            components: [{ type: 'BODY', text: 'Hello {{1}}' }],
          }],
        });
      }
      return graphResponse(200, { messages: [{ id: 'wamid.should-not-send' }] });
    });
    const response = await harness(fetchImpl, { withCatalog: true }).postMessage({
      to: RECIPIENT,
      templateName: 'appointment_confirmation_v1',
      languageCode: 'en_US',
      parameters: ['Arun'],
    });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error.message).toContain('not approved');
  });

  it('lists templates from Meta for an authorized caller', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      data: [{ id: '1', name: 'hello_world', status: 'APPROVED', language: 'en_US', category: 'UTILITY', components: [] }],
    }));
    const response = await harness(fetchImpl, { withCatalog: true }).getTemplates();
    const payload = JSON.parse(response.body) as { data: { count: number; templates: Array<{ name: string }> } };
    expect(response.statusCode).toBe(200);
    expect(payload.data.count).toBe(1);
    expect(payload.data.templates[0].name).toBe('hello_world');
  });

  it('rejects a disabled business template before calling Meta', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      notificationType: 'WASH_REMINDER',
      context: { customerName: 'Arun', formattedVisitDate: '01 January 2027', visitWindow: 'Morning' },
    });
    expect(response.statusCode).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a Meta-style template payload missing template.name', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      type: 'template',
      template: { language: { code: 'en_US' } },
    });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.message).toContain('template.name');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('replays an idempotent template send without calling Meta again', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.idem' }],
    }));
    const api = harness(fetchImpl);
    const body = {
      to: RECIPIENT,
      purpose: 'utility',
      templateKey: TEMPLATE_KEY.BOOKING_CANCELLED,
      parameters: { bookingId: 'b1' },
      idempotencyKey: 'idem-replay',
    };
    const first = await api.postMessage(body);
    const second = await api.postMessage(body);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.body).data.idempotentReplay).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects marketing templates without consent', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      purpose: 'marketing',
      templateKey: TEMPLATE_KEY.MARKETING_OFFER,
      parameters: { offerName: 'Spring' },
    });
    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.body).error.code).toBe('WHATSAPP_AUTH_FAILED');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects an unauthorized send request', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'expected-service-token';
    resetConfigForTests();
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      templateKey: TEMPLATE_KEY.HELLO_WORLD,
    });
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body).error.code).toBe('AUTHENTICATION_ERROR');
    expect(JSON.parse(response.body).error.message).toBe('Caller is not authorized');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('accepts a matching internal service bearer token', async () => {
    process.env.INTERNAL_SERVICE_TOKEN = 'expected-service-token';
    resetConfigForTests();
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.auth' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      message: 'Hello',
    }, { authorization: 'Bearer expected-service-token' });
    expect(response.statusCode).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects recipients outside the development allowlist', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl, { testRecipients: ['911111111111'] }).postMessage({
      to: RECIPIENT,
      message: 'Hello',
    });
    expect(response.statusCode).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects free-form text when session text is disabled', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl, { allowSessionText: false }).postMessage({
      to: RECIPIENT,
      message: 'Hello',
    });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error.code).toBe('VALIDATION_ERROR');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a missing recipient', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({ message: 'Hello' });
    const payload = JSON.parse(response.body) as { success: boolean; error: { code: string; message: string } };
    expect(response.statusCode).toBe(400);
    expect(payload.success).toBe(false);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.message).toBe('Recipient phone number is required');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a missing message when no template is provided', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({ to: RECIPIENT, message: '   ' });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.message).toBe('Provide templateKey, templateName (or a Meta template payload) or message text');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects an invalid phone number', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({ to: '12345', message: 'Hello' });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.message).toBe('Recipient must be a WhatsApp phone number in E.164 format');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects an unresolved Postman recipient placeholder before calling Meta', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl).postMessage({
      to: '{{RECIPIENT_PHONE}}',
      templateKey: 'appointment_confirmed',
      locale: 'en_US',
      languageCode: 'en_US',
      parameters: {
        customerName: 'Arun',
        formattedVisitDate: '02 January 2027',
        serviceName: 'Exterior Wash',
        confirmationNumber: 'CR10245',
      },
    });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string; details: Array<{ field?: string }> } };
    expect(response.statusCode).toBe(400);
    expect(payload.error.code).toBe('VALIDATION_ERROR');
    expect(payload.error.message).toBe('Recipient must be a WhatsApp phone number in E.164 format');
    expect(payload.error.details[0]?.field).toBe('to');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends appointment_confirmed with named parameters', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.named' }],
    }));
    const response = await harness(fetchImpl).postMessage({
      to: RECIPIENT,
      templateKey: 'appointment_confirmed',
      locale: 'en_US',
      parameters: {
        customerName: 'Arun',
        formattedVisitDate: '02 January 2027',
        serviceName: 'Exterior Wash',
        confirmationNumber: 'CR10245',
      },
    });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: RECIPIENT,
      type: 'template',
      template: {
        name: 'appointment_confirmed',
        language: { code: 'en_US' },
        components: [{
          type: 'body',
          parameters: [
            { type: 'text', text: 'Arun' },
            { type: 'text', text: '02 January 2027' },
            { type: 'text', text: 'Exterior Wash' },
            { type: 'text', text: 'CR10245' },
          ],
        }],
      },
    });
  });

  it.each([
    '+91 98765 43210',
    '+91-9876543210',
    '91 98765 43210',
    '09876543210',
    '9876543210',
    'whatsapp:+919876543210',
    '00919876543210',
  ])('accepts formatted recipient %s and sends digits to Meta', async (to) => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.fmt' }],
    }));
    const response = await harness(fetchImpl).postMessage({ to, message: 'Hello' });
    const payload = JSON.parse(response.body) as { data: { to: string; status: string } };
    expect(response.statusCode).toBe(200);
    expect(payload.data.to).toBe(RECIPIENT);
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body).to).toBe(RECIPIENT);
  });

  it('accepts a numeric recipient and sends digits to Meta', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, {
      messages: [{ id: 'wamid.num' }],
    }));
    const response = await harness(fetchImpl).postMessage({ to: 919876543210, message: 'Hello' });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse((fetchImpl.mock.calls[0] as [string, { body: string }])[1].body).to).toBe(RECIPIENT);
  });

  it('fails when the access token is missing and does not call Meta', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl, { config: metaConfig({ accessToken: '' }) }).postMessage({
      to: RECIPIENT,
      message: 'Hello',
    });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(500);
    expect(payload.error.code).toBe('WHATSAPP_CONFIG_MISSING');
    expect(payload.error.message).toBe('WhatsApp access token is not configured');
    expect(JSON.stringify(payload)).not.toContain('Bearer');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps Secrets Manager AccessDeniedException without leaking credentials', async () => {
    const fetchImpl = jest.fn();
    const denied = Object.assign(new Error('User is not authorized to perform: secretsmanager:GetSecretValue'), {
      name: 'AccessDeniedException',
    });
    const response = await handleSendMessageRequest({
      method: 'POST',
      path: '/whatsapp/messages',
      rawBody: JSON.stringify({ to: RECIPIENT, message: 'Hello' }),
      headers: { 'x-correlation-id': 'corr-denied' },
      query: {},
    }, async () => {
      throw denied;
    });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string; details: Array<{ code?: string }> } };
    expect(response.statusCode).toBe(500);
    expect(payload.error.code).toBe('WHATSAPP_CONFIG_MISSING');
    expect(payload.error.message).toContain('Secrets Manager');
    expect(payload.error.details.some((detail) => detail.code === 'awsSecretsManager')).toBe(true);
    expect(JSON.stringify(payload)).not.toContain(ACCESS_TOKEN);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not classify DynamoDB AccessDenied as a Secrets Manager failure', async () => {
    const denied = Object.assign(new Error('User is not authorized to perform: dynamodb:GetItem on resource: conversations'), {
      name: 'AccessDeniedException',
    });
    const response = await handleSendMessageRequest({
      method: 'POST',
      path: '/whatsapp/messages',
      rawBody: JSON.stringify({ to: RECIPIENT, message: 'Hello' }),
      headers: { 'x-correlation-id': 'corr-ddb-denied' },
      query: {},
    }, async () => {
      throw denied;
    });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string; details: Array<{ code?: string }> } };
    expect(response.statusCode).toBe(502);
    expect(payload.error.code).toBe('WHATSAPP_SEND_FAILED');
    expect(payload.error.details.some((detail) => detail.code === 'awsDynamoDb')).toBe(true);
    expect(payload.error.details.some((detail) => detail.code === 'awsSecretsManager')).toBe(false);
  });

  it('fails when the phone number id is missing and does not call Meta', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl, { config: metaConfig({ phoneNumberId: '' }) }).postMessage({
      to: RECIPIENT,
      message: 'Hello',
    });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(500);
    expect(payload.error.code).toBe('WHATSAPP_CONFIG_MISSING');
    expect(payload.error.message).toBe('WhatsApp phone number id is not configured');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails when the API version is missing and does not call Meta', async () => {
    const fetchImpl = jest.fn();
    const response = await harness(fetchImpl, { config: metaConfig({ apiVersion: ' ' }) }).postMessage({
      to: RECIPIENT,
      message: 'Hello',
    });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(500);
    expect(payload.error.code).toBe('WHATSAPP_CONFIG_MISSING');
    expect(payload.error.message).toBe('WhatsApp API version is not configured');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('normalizes a Meta 400 response', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(400, {
      error: { message: `Invalid parameter ${ACCESS_TOKEN}`, type: 'OAuthException', code: 100 },
    }));
    const response = await harness(fetchImpl).postMessage({ to: RECIPIENT, message: 'Hello' });
    const payload = JSON.parse(response.body) as { success: boolean; error: { code: string; message: string } };
    expect(response.statusCode).toBe(400);
    expect(payload.success).toBe(false);
    expect(payload.error).toMatchObject({
      code: 'META_API_ERROR',
      message: 'Invalid parameter [REDACTED]',
    });
    expect(JSON.stringify(payload)).not.toContain(ACCESS_TOKEN);
  });

  it('normalizes a Meta 401 / code 190 token rejection', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(401, {
      error: { message: `bad ${ACCESS_TOKEN}`, type: 'OAuthException', code: 190 },
    }));
    const response = await harness(fetchImpl).postMessage({ to: RECIPIENT, message: 'Hello' });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(401);
    expect(payload.error.code).toBe('WHATSAPP_AUTH_FAILED');
    expect(payload.error.message).toBe('Failed to send WhatsApp message');
    expect(JSON.stringify(payload)).not.toContain(ACCESS_TOKEN);
  });

  it('normalizes a Meta 403 / code 10 permission rejection', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(403, {
      error: { message: `permission ${ACCESS_TOKEN}`, type: 'OAuthException', code: 10 },
    }));
    const response = await harness(fetchImpl).postMessage({ to: RECIPIENT, message: 'Hello' });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(403);
    expect(payload.error.code).toBe('WHATSAPP_AUTH_FAILED');
    expect(payload.error.message).toBe('Failed to send WhatsApp message');
    expect(JSON.stringify(payload)).not.toContain(ACCESS_TOKEN);
  });

  it('normalizes a Meta timeout', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    const response = await harness(fetchImpl).postMessage({ to: RECIPIENT, message: 'Hello' });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(504);
    expect(payload.error.code).toBe('WHATSAPP_SEND_FAILED');
    expect(payload.error.message).toBe('Failed to send WhatsApp message');
  });

  it('normalizes a Meta network failure', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(Object.assign(new Error('connect ECONNRESET'), { name: 'TypeError' }));
    const response = await harness(fetchImpl).postMessage({ to: RECIPIENT, message: 'Hello' });
    const payload = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(response.statusCode).toBe(502);
    expect(payload.error.code).toBe('META_API_ERROR');
    expect(payload.error.message).toBe('Meta WhatsApp API request failed');
  });

  it('does not write the access token or authorization header to logs', async () => {
    const logged: unknown[] = [];
    jest.spyOn(StructuredLogger.prototype, 'info').mockImplementation((entry) => {
      logged.push(entry);
    });
    jest.spyOn(StructuredLogger.prototype, 'error').mockImplementation((entry) => {
      logged.push(entry);
    });
    jest.spyOn(StructuredLogger.prototype, 'warn').mockImplementation((entry) => {
      logged.push(entry);
    });

    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(401, {
      error: { message: `rejected ${ACCESS_TOKEN}`, type: 'OAuthException', code: 190 },
    }));
    await harness(fetchImpl).postMessage({ to: RECIPIENT, message: 'Hello from Car Wash WhatsApp!' });

    const serialized = JSON.stringify(logged);
    expect(serialized).not.toContain(ACCESS_TOKEN);
    expect(serialized).not.toContain('Bearer');
    expect(serialized).not.toContain('authorization');
    expect(serialized).not.toContain(RECIPIENT);
    expect(serialized).not.toContain('Hello from Car Wash WhatsApp!');
    expect(serialized).toContain('whatsapp_send_request_received');
    expect(serialized).toContain('whatsapp_send_attempted');
    expect(serialized).toContain('meta_api_failed');
    expect(serialized).toContain('whatsapp_send_failed');
  });

  it('returns delivery status for a submitted notification', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(graphResponse(200, { messages: [{ id: 'wamid.status' }] }));
    const app = harness(fetchImpl);
    const sent = await app.postMessage({ to: RECIPIENT, templateKey: 'hello_world' });
    const notificationId = (JSON.parse(sent.body) as { data: { notificationId: string } }).data.notificationId;
    const response = await app.getDelivery(notificationId);
    const payload = JSON.parse(response.body) as {
      data: { notificationId: string; messageId: string; status: string; templateName: string; timestamps: { createdAt: string } };
    };
    expect(response.statusCode).toBe(200);
    expect(payload.data).toMatchObject({
      notificationId,
      messageId: 'wamid.status',
      status: 'submitted',
      templateName: 'hello_world',
    });
    expect(payload.data.timestamps.createdAt).toBeTruthy();
  });

  it('returns 404 when the notification id is unknown', async () => {
    const response = await harness(jest.fn()).getDelivery('missing-notification');
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body).error.code).toBe('NOT_FOUND');
  });
});
