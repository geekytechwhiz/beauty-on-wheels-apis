import { CHANNEL_ERROR_CODE } from '../errors/channel-error';
import { TEMPLATE_REGISTRY, WHATSAPP_NOTIFICATION_TYPE } from './registry';
import { validateTemplateSend } from './payload';

describe('template parameter validation', () => {
  it('rejects a missing required parameter before send', () => {
    const definition = TEMPLATE_REGISTRY[WHATSAPP_NOTIFICATION_TYPE.WASH_SCHEDULE_CONFIRMED];
    expect(() => validateTemplateSend(definition, { customerName: 'Arun' }, 'en_US')).toThrow(/Missing template variables/);
  });

  it('rejects an unsupported language', () => {
    const definition = TEMPLATE_REGISTRY.hello_world;
    try {
      validateTemplateSend(definition, {}, 'ml_IN');
      throw new Error('expected validation failure');
    } catch (error) {
      expect(error).toMatchObject({ code: CHANNEL_ERROR_CODE.VALIDATION_ERROR });
    }
  });
});
