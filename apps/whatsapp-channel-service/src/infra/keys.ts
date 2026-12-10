export const conversationPk = (channelUserId: string): string => `CONV#${channelUserId}`;
export const identityPk = (channelUserId: string): string => `IDENT#WHATSAPP#${channelUserId}`;
export const consentPk = (channelUserId: string): string => `CONSENT#WHATSAPP#${channelUserId}`;
export const eventPk = (eventId: string): string => `MSG#${eventId}`;
export const deliveryPk = (notificationId: string): string => `NOTIF#${notificationId}`;
export const deliveryByMetaPk = (whatsappMessageId: string): string => `WAMID#${whatsappMessageId}`;
export const idempotencyPk = (idempotencyKey: string): string => `IDEM#${idempotencyKey}`;

export const SK = {
  STATE: 'STATE',
  IDENTITY: 'IDENTITY',
  MARKETING: 'MARKETING',
  PROCESSED: 'PROCESSED',
  DELIVERY: 'DELIVERY',
  IDEMPOTENCY: 'IDEMPOTENCY',
} as const;
