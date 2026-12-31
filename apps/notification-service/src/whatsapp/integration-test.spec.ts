import {
  buildIntegrationTestChannelRequest,
  INTEGRATION_TEST_BODY_PARAMETERS,
  integrationTestRecipient,
  isWhatsAppIntegrationTestMode,
} from './integration-test';

describe('WhatsApp integration test mode', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
  });

  it('is off by default', () => {
    delete process.env.NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE;
    delete process.env.WHATSAPP_INTEGRATION_TEST_MODE;
    process.env.STAGE = 'dev';
    expect(isWhatsAppIntegrationTestMode()).toBe(false);
  });

  it('cannot be enabled in production', () => {
    process.env.NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE = 'true';
    process.env.STAGE = 'production';
    expect(isWhatsAppIntegrationTestMode()).toBe(false);
  });

  it('reads the test recipient from the environment', () => {
    process.env.NOTIFICATIONS_WHATSAPP_TEST_RECIPIENT = '+91 90372 43199';
    expect(integrationTestRecipient()).toBe('919037243199');
  });

  it('builds the fixed appointment_confirmed payload once', () => {
    process.env.NOTIFICATIONS_WHATSAPP_TEST_TEMPLATE_NAME = 'appointment_confirmed';
    process.env.NOTIFICATIONS_WHATSAPP_TEST_TEMPLATE_LANGUAGE = 'en_US';
    expect(buildIntegrationTestChannelRequest({
      to: '919037243199',
      notificationType: 'WASH_COMPLETED',
      ruleCode: 'C05',
      idempotencyKey: 'whatsapp:biz',
      correlationId: 'corr-1',
      businessEntityId: 'visit-123',
    })).toEqual({
      messaging_product: 'whatsapp',
      to: '919037243199',
      type: 'template',
      template: {
        name: 'appointment_confirmed',
        language: { code: 'en_US' },
        components: [{
          type: 'body',
          parameters: INTEGRATION_TEST_BODY_PARAMETERS.map((text) => ({ type: 'text', text })),
        }],
      },
      correlationId: 'corr-1',
      idempotencyKey: 'whatsapp:biz',
      originalNotificationType: 'WASH_COMPLETED',
      originalTemplateName: 'carish_wash_completed',
      integrationTestMode: true,
      ruleCode: 'C05',
      businessEntityId: 'visit-123',
    });
  });
});
