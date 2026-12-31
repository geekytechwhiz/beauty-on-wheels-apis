import { parseDirectComponents, isMetaTemplateName, expectedBodyParameterCount } from './direct';

describe('direct Meta template helpers', () => {
  it('accepts Meta template names and rejects internal keys', () => {
    expect(isMetaTemplateName('carish_refund_completed')).toBe(true);
    expect(isMetaTemplateName('WASH_REMINDER')).toBe(false);
  });

  it('parses body, header and button components', () => {
    expect(parseDirectComponents([
      { type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/a.png' } }] },
      { type: 'body', parameters: [{ type: 'text', text: 'Arun' }] },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'plan-1' }] },
    ])).toEqual([
      { type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/a.png' } }] },
      { type: 'body', parameters: [{ type: 'text', text: 'Arun' }] },
      { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'plan-1' }] },
    ]);
  });

  it('counts positional body placeholders from Meta metadata', () => {
    expect(expectedBodyParameterCount({
      id: '1',
      name: 'appointment_confirmed',
      status: 'APPROVED',
      language: 'en_US',
      components: [{ type: 'BODY', text: 'Hi {{1}}, {{2}} {{3}} {{4}}' }],
    })).toBe(4);
  });
});
