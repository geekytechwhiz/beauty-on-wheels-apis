import { createLogger } from '@api-hub/observability';

const logger = createLogger({ service: 'notification-whatsapp-integration-test', redactPII: true });

const PRODUCTION_STAGES = new Set(['production', 'prod']);

/** Fixed body values for the approved `appointment_confirmed` template during integration testing. */
export const INTEGRATION_TEST_BODY_PARAMETERS = ['Arun', '02 January 2027', 'Exterior Wash', 'CR10245'] as const;

/** Intended future Meta names. Registry mappings stay unchanged until those templates are approved. */
export const INTENDED_TEMPLATE_NAME: Readonly<Record<string, string>> = {
  PACKAGE_ACTIVATED: 'carish_package_activated',
  WASH_SCHEDULE_CONFIRMED: 'appointment_confirmed',
  WASH_REMINDER: 'carish_wash_reminder',
  WASH_COMPLETED: 'carish_wash_completed',
  WASH_CANCELLED: 'carish_wash_cancelled',
  WASH_RESCHEDULED: 'carish_wash_rescheduled',
  WASH_DELAYED: 'carish_wash_delayed',
  CUSTOMER_ACTION_REQUIRED: 'carish_customer_action_required',
  RENEWAL_REMINDER: 'carish_renewal_reminder',
  SUBSCRIPTION_RENEWED: 'carish_subscription_renewed',
  PAYMENT_FAILED: 'carish_payment_failed',
  REFUND_COMPLETED: 'carish_refund_completed',
  SUBSCRIPTION_CANCELLED: 'carish_subscription_cancelled',
  PARTNER_NEW_PROPOSAL: 'carish_partner_new_proposal',
  MANAGER_DAILY_WORKLOAD: 'carish_manager_daily_workload',
  CAPACITY_SHORTAGE: 'carish_capacity_shortage',
  OPERATIONAL_EXCEPTION: 'carish_operational_exception',
  STAFF_AVAILABILITY: 'carish_staff_availability',
  CREW_DAILY_WORKLOAD: 'carish_crew_daily_workload',
  CREW_SCHEDULE_CHANGED: 'carish_crew_schedule_changed',
};

export interface IntegrationTestChannelRequest {
  messaging_product: 'whatsapp';
  to: string;
  type: 'template';
  template: {
    name: string;
    language: { code: string };
    components: Array<{
      type: 'body';
      parameters: Array<{ type: 'text'; text: string }>;
    }>;
  };
  correlationId?: string;
  idempotencyKey: string;
  originalNotificationType: string;
  originalTemplateName: string;
  integrationTestMode: true;
  ruleCode: string;
  businessEntityId?: string;
}

function flag(name: string): boolean {
  return (process.env[name] ?? '').trim().toLowerCase() === 'true';
}

export function currentStage(): string {
  return (process.env.STAGE ?? process.env.SLS_STAGE ?? '').trim().toLowerCase();
}

export function isProductionStage(stage = currentStage()): boolean {
  return PRODUCTION_STAGES.has(stage);
}

/** Local and DEV only. Production always stays off, even if the flag is set. */
export function isWhatsAppIntegrationTestMode(): boolean {
  if (!flag('NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE') && !flag('WHATSAPP_INTEGRATION_TEST_MODE')) {
    return false;
  }
  if (isProductionStage()) {
    logger.error({ event: 'whatsapp_integration_test_mode_blocked', reason: 'production', stage: currentStage() });
    return false;
  }
  return true;
}

export function integrationTestRecipient(): string | undefined {
  const raw = (process.env.NOTIFICATIONS_WHATSAPP_TEST_RECIPIENT ?? process.env.WHATSAPP_TEST_RECIPIENT ?? '').trim();
  const digits = raw.replace(/^\+/, '').replace(/\D/g, '');
  return digits || undefined;
}

export function integrationTestTemplateName(): string {
  return (process.env.NOTIFICATIONS_WHATSAPP_TEST_TEMPLATE_NAME ?? process.env.WHATSAPP_TEST_TEMPLATE_NAME ?? 'appointment_confirmed').trim()
    || 'appointment_confirmed';
}

export function integrationTestTemplateLanguage(): string {
  return (process.env.NOTIFICATIONS_WHATSAPP_TEST_TEMPLATE_LANGUAGE ?? process.env.WHATSAPP_TEST_TEMPLATE_LANGUAGE ?? 'en_US').trim()
    || 'en_US';
}

export function originalTemplateName(notificationType: string): string {
  return INTENDED_TEMPLATE_NAME[notificationType] ?? notificationType;
}

export function maskRecipient(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 4) return '****';
  return `${'*'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}

/** One payload for every eligible business notification while integration test mode is on. */
export function buildIntegrationTestChannelRequest(input: {
  to: string;
  notificationType: string;
  ruleCode: string;
  idempotencyKey: string;
  correlationId?: string;
  businessEntityId?: string;
}): IntegrationTestChannelRequest {
  return {
    messaging_product: 'whatsapp',
    to: input.to,
    type: 'template',
    template: {
      name: integrationTestTemplateName(),
      language: { code: integrationTestTemplateLanguage() },
      components: [
        {
          type: 'body',
          parameters: INTEGRATION_TEST_BODY_PARAMETERS.map((text) => ({ type: 'text', text })),
        },
      ],
    },
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
    idempotencyKey: input.idempotencyKey,
    originalNotificationType: input.notificationType,
    originalTemplateName: originalTemplateName(input.notificationType),
    integrationTestMode: true,
    ruleCode: input.ruleCode,
    ...(input.businessEntityId ? { businessEntityId: input.businessEntityId } : {}),
  };
}
