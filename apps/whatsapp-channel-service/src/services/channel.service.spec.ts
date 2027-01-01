import { InMemoryConversationStore } from '../repositories/conversation.repository';
import { MetaWhatsAppProvider } from '../providers/meta-whatsapp.provider';
import { ConversationFlow } from '../flows/conversation.flow';
import { CustomerChannelService } from './customer-channel.service';
import { WhatsAppChannelService } from './channel.service';

describe('WhatsAppChannelService idempotency', () => {
  it('acknowledges a duplicate webhook without handling it twice', async () => {
    const store = new InMemoryConversationStore();
    const handles: string[] = [];
    const meta = {
      parseStatuses: () => [],
      parseMessages: () => [{ messageId: 'm1', from: '9198', type: 'text', text: 'hi' }],
      markRead: jest.fn().mockResolvedValue(undefined),
    } as unknown as MetaWhatsAppProvider;
    const flow = { handle: jest.fn(async (message: { messageId: string }) => { handles.push(message.messageId); }) } as unknown as ConversationFlow;
    const customers = { resolveCustomer: jest.fn().mockResolvedValue('customer-1') } as unknown as CustomerChannelService;
    const service = new WhatsAppChannelService(store, meta, flow, customers);
    const payload = { object: 'whatsapp_business_account' };

    await service.processWebhook(payload, 'corr-1');
    await service.processWebhook(payload, 'corr-1');

    expect(handles).toEqual(['m1']);
  });

  it('releases the claim when handling fails so a retry can proceed', async () => {
    const store = new InMemoryConversationStore();
    let attempts = 0;
    const meta = {
      parseStatuses: () => [{ eventId: 'm1:sent:', messageId: 'm1', status: 'sent' }],
      parseMessages: () => [{ messageId: 'm1', from: '9198', type: 'text', text: 'hi' }],
      markRead: jest.fn().mockResolvedValue(undefined),
    } as unknown as MetaWhatsAppProvider;
    const flow = {
      handle: jest.fn(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('downstream timeout');
      }),
    } as unknown as ConversationFlow;
    const customers = { resolveCustomer: jest.fn().mockResolvedValue(undefined) } as unknown as CustomerChannelService;
    const service = new WhatsAppChannelService(store, meta, flow, customers);

    await expect(service.processWebhook({}, 'corr-1')).rejects.toThrow('downstream timeout');
    await service.processWebhook({}, 'corr-2');
    expect(attempts).toBe(2);
  });

  it('persists sent, delivered and read statuses and ignores out-of-order regressions', async () => {
    const store = new InMemoryConversationStore();
    await store.putDelivery({
      notificationId: 'n1',
      whatsappMessageId: 'wamid.1',
      status: 'submitted',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      expiresAt: 9999999999,
    });
    const statuses = [
      { eventId: 'wamid.1:delivered:3', messageId: 'wamid.1', status: 'delivered', timestamp: '3' },
      { eventId: 'wamid.1:sent:2', messageId: 'wamid.1', status: 'sent', timestamp: '2' },
      { eventId: 'wamid.1:read:4', messageId: 'wamid.1', status: 'read', timestamp: '4' },
    ];
    let index = 0;
    const meta = {
      parseStatuses: () => [statuses[index]],
      parseMessages: () => [],
    } as unknown as MetaWhatsAppProvider;
    const service = new WhatsAppChannelService(
      store,
      meta,
      { handle: jest.fn() } as unknown as ConversationFlow,
      { resolveCustomer: jest.fn() } as unknown as CustomerChannelService,
    );

    await service.processWebhook({}, 'corr-status');
    index = 1;
    await service.processWebhook({}, 'corr-status');
    index = 2;
    await service.processWebhook({}, 'corr-status');
    await service.processWebhook({}, 'corr-status');

    await expect(store.getDeliveryByNotificationId('n1')).resolves.toMatchObject({
      status: 'read',
      deliveredAt: '1970-01-01T00:00:03.000Z',
      readAt: '1970-01-01T00:00:04.000Z',
    });
  });

  it('persists failed delivery error details', async () => {
    const store = new InMemoryConversationStore();
    await store.putDelivery({
      notificationId: 'n-fail',
      whatsappMessageId: 'wamid.fail',
      status: 'submitted',
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      expiresAt: 9999999999,
    });
    const meta = {
      parseStatuses: () => [{
        eventId: 'wamid.fail:failed:10',
        messageId: 'wamid.fail',
        status: 'failed',
        timestamp: '10',
        errors: [{ code: 131026, title: 'Message undeliverable', message: 'Receiver is incapable of receiving this message' }],
      }],
      parseMessages: () => [],
    } as unknown as MetaWhatsAppProvider;
    const service = new WhatsAppChannelService(
      store,
      meta,
      { handle: jest.fn() } as unknown as ConversationFlow,
      { resolveCustomer: jest.fn() } as unknown as CustomerChannelService,
    );

    await service.processWebhook({}, 'corr-fail');
    await expect(store.getDeliveryByNotificationId('n-fail')).resolves.toMatchObject({
      status: 'failed',
      metaErrorCode: 131026,
      metaErrorTitle: 'Message undeliverable',
      metaErrorMessage: 'Receiver is incapable of receiving this message',
      failedAt: '1970-01-01T00:00:10.000Z',
    });
  });
});
