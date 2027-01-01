import { TEMPLATE_KEY, TEMPLATE_REGISTRY, WHATSAPP_NOTIFICATION_TYPE, resolveTemplateKey } from './registry';
import { buildTemplateComponents, mapContextToVariables, validateTemplateSend } from './payload';

describe('WhatsApp template registry', () => {
  it('keeps hello_world enabled with no parameters', () => {
    const definition = TEMPLATE_REGISTRY[TEMPLATE_KEY.HELLO_WORLD];
    expect(definition).toMatchObject({ metaName: 'hello_world', enabled: true, approved: true, requiredVariables: [] });
    expect(buildTemplateComponents(definition, {})).toEqual([]);
  });

  it('maps WASH_SCHEDULE_CONFIRMED to the approved appointment_confirmed template', () => {
    const definition = TEMPLATE_REGISTRY[WHATSAPP_NOTIFICATION_TYPE.WASH_SCHEDULE_CONFIRMED];
    const context = {
      customerName: 'Arun',
      formattedVisitDate: '01 January 2027',
      serviceName: 'Car wash schedule',
      confirmationNumber: 'plan-1',
      vehicleNumber: 'KL 07 AB 1234',
    };
    const variables = mapContextToVariables(definition, context);
    validateTemplateSend(definition, variables, 'en_US');
    expect(definition.metaName).toBe('appointment_confirmed');
    expect(buildTemplateComponents(definition, variables)).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Arun' },
          { type: 'text', text: '01 January 2027' },
          { type: 'text', text: 'Car wash schedule' },
          { type: 'text', text: 'plan-1' },
        ],
      },
    ]);
  });

  it('disables business notifications that have no suitable approved template', () => {
    const definition = TEMPLATE_REGISTRY[WHATSAPP_NOTIFICATION_TYPE.WASH_REMINDER];
    expect(definition.enabled).toBe(false);
    expect(() => validateTemplateSend(definition, { customerName: 'Arun' }, 'en_US')).toThrow(/disabled/);
  });

  it('replaces a template by changing only registry mapping', () => {
    const current = TEMPLATE_REGISTRY[WHATSAPP_NOTIFICATION_TYPE.WASH_SCHEDULE_CONFIRMED];
    const future = {
      ...current,
      metaName: 'carish_wash_schedule',
      requiredVariables: ['customerName', 'vehicleNumber', 'formattedVisitDate', 'visitWindow'],
      bodyParameters: [
        { type: 'text' as const, source: 'customerName' },
        { type: 'text' as const, source: 'vehicleNumber' },
        { type: 'text' as const, source: 'formattedVisitDate' },
        { type: 'text' as const, source: 'visitWindow' },
      ],
    };
    const context = {
      customerName: 'Arun',
      vehicleNumber: 'KL 07 AB 1234',
      formattedVisitDate: '01 January 2027',
      visitWindow: 'Morning',
      serviceName: 'Exterior Wash',
      confirmationNumber: 'plan-1',
    };
    expect(buildTemplateComponents(future, context)[0].parameters?.map((item) => item.text)).toEqual([
      'Arun',
      'KL 07 AB 1234',
      '01 January 2027',
      'Morning',
    ]);
  });

  it('resolves notification types and Meta names', () => {
    expect(resolveTemplateKey('WASH_SCHEDULE_CONFIRMED')).toBe('WASH_SCHEDULE_CONFIRMED');
    expect(resolveTemplateKey('appointment_confirmed')).toBe('appointment_confirmed');
    expect(resolveTemplateKey('hello_world')).toBe('hello_world');
    expect(resolveTemplateKey('cancellation_confirmation')).toBeUndefined();
    expect(resolveTemplateKey('appointment_cancelled')).toBeUndefined();
  });
});
