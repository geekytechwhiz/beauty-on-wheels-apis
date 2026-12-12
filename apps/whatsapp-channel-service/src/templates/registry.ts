export const MESSAGE_PURPOSE = {
  AUTHENTICATION: 'authentication',
  UTILITY: 'utility',
  MARKETING: 'marketing',
} as const;

export type MessagePurpose = (typeof MESSAGE_PURPOSE)[keyof typeof MESSAGE_PURPOSE];

export const TEMPLATE_KEY = {
  AUTH_OTP: 'AUTH_OTP',
  BOOKING_CONFIRMATION: 'BOOKING_CONFIRMATION',
  BOOKING_REMINDER: 'BOOKING_REMINDER',
  BOOKING_CANCELLED: 'BOOKING_CANCELLED',
  PAYMENT_PENDING: 'PAYMENT_PENDING',
  PAYMENT_SUCCESS: 'PAYMENT_SUCCESS',
  MARKETING_OFFER: 'MARKETING_OFFER',
  HELLO_WORLD: 'hello_world',
} as const;

export type TemplateKey = (typeof TEMPLATE_KEY)[keyof typeof TEMPLATE_KEY];

export interface WhatsAppTemplateDefinition {
  key: TemplateKey;
  metaName: string;
  language: string;
  version: string;
  purpose: MessagePurpose;
  requiredVariables: string[];
  /** Variable names that must never be logged or persisted (e.g. OTP codes). */
  sensitiveVariables: string[];
  marketing: boolean;
  approved: boolean;
}

export const TEMPLATE_REGISTRY: Record<TemplateKey, WhatsAppTemplateDefinition> = {
  AUTH_OTP: {
    key: TEMPLATE_KEY.AUTH_OTP,
    metaName: 'auth_otp_v1',
    language: 'en',
    version: '1',
    purpose: MESSAGE_PURPOSE.AUTHENTICATION,
    requiredVariables: ['otp'],
    sensitiveVariables: ['otp'],
    marketing: false,
    approved: true,
  },
  BOOKING_CONFIRMATION: {
    key: TEMPLATE_KEY.BOOKING_CONFIRMATION,
    metaName: 'booking_confirmation_v1',
    language: 'en',
    version: '1',
    purpose: MESSAGE_PURPOSE.UTILITY,
    requiredVariables: ['bookingId', 'date', 'amount'],
    sensitiveVariables: [],
    marketing: false,
    approved: true,
  },
  BOOKING_REMINDER: {
    key: TEMPLATE_KEY.BOOKING_REMINDER,
    metaName: 'booking_reminder_v1',
    language: 'en',
    version: '1',
    purpose: MESSAGE_PURPOSE.UTILITY,
    requiredVariables: ['bookingId', 'date', 'time'],
    sensitiveVariables: [],
    marketing: false,
    approved: true,
  },
  BOOKING_CANCELLED: {
    key: TEMPLATE_KEY.BOOKING_CANCELLED,
    metaName: 'booking_cancelled_v1',
    language: 'en',
    version: '1',
    purpose: MESSAGE_PURPOSE.UTILITY,
    requiredVariables: ['bookingId'],
    sensitiveVariables: [],
    marketing: false,
    approved: true,
  },
  PAYMENT_PENDING: {
    key: TEMPLATE_KEY.PAYMENT_PENDING,
    metaName: 'payment_pending_v1',
    language: 'en',
    version: '1',
    purpose: MESSAGE_PURPOSE.UTILITY,
    requiredVariables: ['bookingId', 'amount'],
    sensitiveVariables: [],
    marketing: false,
    approved: true,
  },
  PAYMENT_SUCCESS: {
    key: TEMPLATE_KEY.PAYMENT_SUCCESS,
    metaName: 'payment_success_v1',
    language: 'en',
    version: '1',
    purpose: MESSAGE_PURPOSE.UTILITY,
    requiredVariables: ['bookingId', 'amount'],
    sensitiveVariables: [],
    marketing: false,
    approved: true,
  },
  MARKETING_OFFER: {
    key: TEMPLATE_KEY.MARKETING_OFFER,
    metaName: 'marketing_offer_v1',
    language: 'en',
    version: '1',
    purpose: MESSAGE_PURPOSE.MARKETING,
    requiredVariables: ['offerName'],
    sensitiveVariables: [],
    marketing: true,
    approved: true,
  },
  hello_world: {
    key: TEMPLATE_KEY.HELLO_WORLD,
    metaName: 'hello_world',
    language: 'en_US',
    version: '1',
    purpose: MESSAGE_PURPOSE.UTILITY,
    requiredVariables: [],
    sensitiveVariables: [],
    marketing: false,
    approved: true,
  },
};

export function isTemplateKey(value: string): value is TemplateKey {
  return Object.prototype.hasOwnProperty.call(TEMPLATE_REGISTRY, value);
}

/** Resolve a registered key or Meta template name to the internal template key. */
export function resolveTemplateKey(value: string): TemplateKey | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (isTemplateKey(trimmed)) return trimmed;
  for (const definition of Object.values(TEMPLATE_REGISTRY)) {
    if (definition.metaName === trimmed) return definition.key;
  }
  return undefined;
}

export function isMessagePurpose(value: string): value is MessagePurpose {
  return (Object.values(MESSAGE_PURPOSE) as string[]).includes(value);
}

export function missingTemplateVariables(
  definition: WhatsAppTemplateDefinition,
  variables: Record<string, string>,
): string[] {
  return definition.requiredVariables.filter((name) => !variables[name]?.trim());
}

export function renderTemplateParameters(
  definition: WhatsAppTemplateDefinition,
  variables: Record<string, string>,
): Array<{ type: 'text'; text: string }> {
  return definition.requiredVariables.map((name) => ({ type: 'text', text: variables[name] }));
}

export function redactTemplateVariables(
  definition: WhatsAppTemplateDefinition,
  variables: Record<string, string>,
): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(variables)) {
    redacted[key] = definition.sensitiveVariables.includes(key) ? '[REDACTED]' : value;
  }
  return redacted;
}
