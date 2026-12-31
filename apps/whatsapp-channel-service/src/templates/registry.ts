import { PARAMETER_FORMAT, type ParameterFormat, type TemplateButtonDefinition, type TemplateParameterSource } from './types';

export const MESSAGE_PURPOSE = {
  AUTHENTICATION: 'authentication',
  UTILITY: 'utility',
  MARKETING: 'marketing',
} as const;

export type MessagePurpose = (typeof MESSAGE_PURPOSE)[keyof typeof MESSAGE_PURPOSE];

/** Internal Carish notification identifiers. Meta template names live only in this registry. */
export const WHATSAPP_NOTIFICATION_TYPE = {
  PACKAGE_ACTIVATED: 'PACKAGE_ACTIVATED',
  WASH_SCHEDULE_CONFIRMED: 'WASH_SCHEDULE_CONFIRMED',
  WASH_REMINDER: 'WASH_REMINDER',
  WASH_COMPLETED: 'WASH_COMPLETED',
  WASH_CANCELLED: 'WASH_CANCELLED',
  WASH_RESCHEDULED: 'WASH_RESCHEDULED',
  WASH_DELAYED: 'WASH_DELAYED',
  CUSTOMER_ACTION_REQUIRED: 'CUSTOMER_ACTION_REQUIRED',
  RENEWAL_REMINDER: 'RENEWAL_REMINDER',
  SUBSCRIPTION_RENEWED: 'SUBSCRIPTION_RENEWED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  REFUND_COMPLETED: 'REFUND_COMPLETED',
  SUBSCRIPTION_CANCELLED: 'SUBSCRIPTION_CANCELLED',
  PARTNER_NEW_PROPOSAL: 'PARTNER_NEW_PROPOSAL',
  MANAGER_DAILY_WORKLOAD: 'MANAGER_DAILY_WORKLOAD',
  CAPACITY_SHORTAGE: 'CAPACITY_SHORTAGE',
  OPERATIONAL_EXCEPTION: 'OPERATIONAL_EXCEPTION',
  STAFF_AVAILABILITY: 'STAFF_AVAILABILITY',
  CREW_DAILY_WORKLOAD: 'CREW_DAILY_WORKLOAD',
  CREW_SCHEDULE_CHANGED: 'CREW_SCHEDULE_CHANGED',
} as const;

export type WhatsAppNotificationType = (typeof WHATSAPP_NOTIFICATION_TYPE)[keyof typeof WHATSAPP_NOTIFICATION_TYPE];

export const TEMPLATE_KEY = {
  AUTH_OTP: 'AUTH_OTP',
  BOOKING_CONFIRMATION: 'BOOKING_CONFIRMATION',
  BOOKING_REMINDER: 'BOOKING_REMINDER',
  BOOKING_CANCELLED: 'BOOKING_CANCELLED',
  PAYMENT_PENDING: 'PAYMENT_PENDING',
  PAYMENT_SUCCESS: 'PAYMENT_SUCCESS',
  MARKETING_OFFER: 'MARKETING_OFFER',
  HELLO_WORLD: 'hello_world',
  SAMPLE_SHIPPING_CONFIRMATION: 'sample_shipping_confirmation',
  APPOINTMENT_CONFIRMED: 'appointment_confirmed',
  ...WHATSAPP_NOTIFICATION_TYPE,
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
  enabled: boolean;
  parameterFormat: ParameterFormat;
  headerParameters?: TemplateParameterSource[];
  bodyParameters?: TemplateParameterSource[];
  buttons?: TemplateButtonDefinition[];
  supportedLanguages: string[];
  notificationType?: WhatsAppNotificationType;
}

const body = (...sources: string[]): TemplateParameterSource[] => sources.map((source) => ({ type: 'text', source }));

function utility(
  key: TemplateKey,
  metaName: string,
  requiredVariables: string[],
  over: Partial<WhatsAppTemplateDefinition> = {},
): WhatsAppTemplateDefinition {
  return {
    key,
    metaName,
    language: requiredVariables.length === 0 && key === 'hello_world' ? 'en_US' : 'en',
    version: '1',
    purpose: MESSAGE_PURPOSE.UTILITY,
    requiredVariables,
    sensitiveVariables: [],
    marketing: false,
    approved: true,
    enabled: true,
    parameterFormat: PARAMETER_FORMAT.POSITIONAL,
    bodyParameters: body(...requiredVariables),
    supportedLanguages: ['en', 'en_US'],
    ...over,
  };
}

function pending(notificationType: WhatsAppNotificationType, requiredVariables: string[]): WhatsAppTemplateDefinition {
  return utility(notificationType, '', requiredVariables, {
    language: 'en_US',
    approved: false,
    enabled: false,
    notificationType,
    supportedLanguages: ['en_US'],
  });
}

export const TEMPLATE_REGISTRY: Record<TemplateKey, WhatsAppTemplateDefinition> = {
  AUTH_OTP: utility(TEMPLATE_KEY.AUTH_OTP, 'auth_otp_v1', ['otp'], {
    purpose: MESSAGE_PURPOSE.AUTHENTICATION,
    sensitiveVariables: ['otp'],
  }),
  BOOKING_CONFIRMATION: utility(TEMPLATE_KEY.BOOKING_CONFIRMATION, 'booking_confirmation_v1', ['bookingId', 'date', 'amount']),
  BOOKING_REMINDER: utility(TEMPLATE_KEY.BOOKING_REMINDER, 'booking_reminder_v1', ['bookingId', 'date', 'time']),
  BOOKING_CANCELLED: utility(TEMPLATE_KEY.BOOKING_CANCELLED, 'booking_cancelled_v1', ['bookingId']),
  PAYMENT_PENDING: utility(TEMPLATE_KEY.PAYMENT_PENDING, 'payment_pending_v1', ['bookingId', 'amount']),
  PAYMENT_SUCCESS: utility(TEMPLATE_KEY.PAYMENT_SUCCESS, 'payment_success_v1', ['bookingId', 'amount']),
  MARKETING_OFFER: utility(TEMPLATE_KEY.MARKETING_OFFER, 'marketing_offer_v1', ['offerName'], {
    purpose: MESSAGE_PURPOSE.MARKETING,
    marketing: true,
  }),
  sample_shipping_confirmation: utility(TEMPLATE_KEY.SAMPLE_SHIPPING_CONFIRMATION, 'sample_shipping_confirmation', [], {
    language: 'en_US',
    supportedLanguages: ['en_US'],
  }),
  hello_world: utility(TEMPLATE_KEY.HELLO_WORLD, 'hello_world', [], {
    language: 'en_US',
    supportedLanguages: ['en_US'],
  }),
  appointment_confirmed: utility(
    TEMPLATE_KEY.APPOINTMENT_CONFIRMED,
    'appointment_confirmed',
    ['customerName', 'formattedVisitDate', 'serviceName', 'confirmationNumber'],
    { language: 'en_US', supportedLanguages: ['en_US'] },
  ),

  PACKAGE_ACTIVATED: pending(WHATSAPP_NOTIFICATION_TYPE.PACKAGE_ACTIVATED, ['customerName', 'packageName', 'formattedActivationDate']),
  WASH_SCHEDULE_CONFIRMED: utility(
    WHATSAPP_NOTIFICATION_TYPE.WASH_SCHEDULE_CONFIRMED,
    'appointment_confirmed',
    ['customerName', 'formattedVisitDate', 'serviceName', 'confirmationNumber'],
    {
      language: 'en_US',
      supportedLanguages: ['en_US'],
      notificationType: WHATSAPP_NOTIFICATION_TYPE.WASH_SCHEDULE_CONFIRMED,
    },
  ),
  WASH_REMINDER: pending(WHATSAPP_NOTIFICATION_TYPE.WASH_REMINDER, ['customerName', 'formattedVisitDate', 'visitWindow']),
  WASH_COMPLETED: pending(WHATSAPP_NOTIFICATION_TYPE.WASH_COMPLETED, ['customerName', 'formattedVisitDate']),
  WASH_CANCELLED: pending(WHATSAPP_NOTIFICATION_TYPE.WASH_CANCELLED, ['customerName', 'formattedVisitDate']),
  WASH_RESCHEDULED: pending(WHATSAPP_NOTIFICATION_TYPE.WASH_RESCHEDULED, ['customerName', 'formattedVisitDate']),
  WASH_DELAYED: pending(WHATSAPP_NOTIFICATION_TYPE.WASH_DELAYED, ['customerName', 'visitWindow']),
  CUSTOMER_ACTION_REQUIRED: pending(WHATSAPP_NOTIFICATION_TYPE.CUSTOMER_ACTION_REQUIRED, ['customerName', 'requiredAction']),
  RENEWAL_REMINDER: pending(WHATSAPP_NOTIFICATION_TYPE.RENEWAL_REMINDER, ['packageName', 'formattedRenewalDate', 'amount']),
  SUBSCRIPTION_RENEWED: pending(WHATSAPP_NOTIFICATION_TYPE.SUBSCRIPTION_RENEWED, ['packageName', 'amount', 'formattedRenewalDate']),
  PAYMENT_FAILED: pending(WHATSAPP_NOTIFICATION_TYPE.PAYMENT_FAILED, ['packageName', 'amount', 'paymentAction']),
  REFUND_COMPLETED: pending(WHATSAPP_NOTIFICATION_TYPE.REFUND_COMPLETED, ['amount', 'reference']),
  SUBSCRIPTION_CANCELLED: pending(WHATSAPP_NOTIFICATION_TYPE.SUBSCRIPTION_CANCELLED, ['packageName', 'formattedCancellationDate']),
  PARTNER_NEW_PROPOSAL: pending(WHATSAPP_NOTIFICATION_TYPE.PARTNER_NEW_PROPOSAL, ['communityName', 'serviceWindow']),
  MANAGER_DAILY_WORKLOAD: pending(WHATSAPP_NOTIFICATION_TYPE.MANAGER_DAILY_WORKLOAD, ['formattedVisitDate', 'washCount']),
  CAPACITY_SHORTAGE: pending(WHATSAPP_NOTIFICATION_TYPE.CAPACITY_SHORTAGE, ['communityName', 'formattedVisitDate']),
  OPERATIONAL_EXCEPTION: pending(WHATSAPP_NOTIFICATION_TYPE.OPERATIONAL_EXCEPTION, ['communityName', 'issueSummary']),
  STAFF_AVAILABILITY: pending(WHATSAPP_NOTIFICATION_TYPE.STAFF_AVAILABILITY, ['staffName', 'formattedVisitDate']),
  CREW_DAILY_WORKLOAD: pending(WHATSAPP_NOTIFICATION_TYPE.CREW_DAILY_WORKLOAD, ['communityName', 'formattedVisitDate', 'washCount']),
  CREW_SCHEDULE_CHANGED: pending(WHATSAPP_NOTIFICATION_TYPE.CREW_SCHEDULE_CHANGED, ['communityName', 'formattedVisitDate']),
};

export function isTemplateKey(value: string): value is TemplateKey {
  return Object.prototype.hasOwnProperty.call(TEMPLATE_REGISTRY, value);
}

export function isWhatsAppNotificationType(value: string): value is WhatsAppNotificationType {
  return Object.prototype.hasOwnProperty.call(WHATSAPP_NOTIFICATION_TYPE, value);
}

/** Resolve a registered key, notification type, or Meta template name to the internal template key. */
export function resolveTemplateKey(value: string): TemplateKey | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (isTemplateKey(trimmed)) return trimmed;
  for (const definition of Object.values(TEMPLATE_REGISTRY)) {
    if (definition.metaName && definition.metaName === trimmed) return definition.key;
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
