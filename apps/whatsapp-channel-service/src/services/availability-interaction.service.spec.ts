import { AvailabilityInteractionService, parseAvailabilityPayload } from './availability-interaction.service';

describe('WhatsApp staff availability replies', () => {
  it('parses a correlated quick-reply payload', () => {
    expect(parseAvailabilityPayload({
      messageId: 'm1',
      from: '9198',
      type: 'button',
      interactiveId: 'availability:vendor-1:staff-1:user-1:2027-01-06:available',
    })).toEqual({
      vendorId: 'vendor-1',
      staffId: 'staff-1',
      userId: 'user-1',
      date: '2027-01-06',
      status: 'available',
    });
  });

  it('updates availability only when the WhatsApp identity matches the staff user', async () => {
    const invoke = jest.fn().mockResolvedValue({ data: { status: 'available' } });
    const service = new AvailabilityInteractionService('declare-fn', invoke);
    await expect(service.handle({
      messageId: 'm1',
      from: '9198',
      type: 'button',
      interactiveId: 'availability:vendor-1:staff-1:user-1:2027-01-06:unavailable',
    }, 'user-1')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('declare-fn', expect.objectContaining({ status: 'unavailable', staffId: 'staff-1' }));
  });

  it('ignores unrelated inbound messages', async () => {
    const invoke = jest.fn();
    const service = new AvailabilityInteractionService('declare-fn', invoke);
    await expect(service.handle({ messageId: 'm1', from: '9198', type: 'text', text: 'hi' }, 'user-1')).resolves.toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });
});
