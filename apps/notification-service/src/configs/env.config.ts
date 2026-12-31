import { NOTIFICATION_APP, type NotificationApp } from '../domain/constants';

function flag(name: string): boolean {
  return (process.env[name] ?? '').trim().toLowerCase() === 'true';
}

function list(name: string): string[] {
  return (process.env[name] ?? '').split(',').map((value) => value.trim()).filter(Boolean);
}

/** Read on access, so a changed Lambda environment or a test override is always honoured. */
export const env = {
  get TABLE_NAME(): string {
    return process.env.DYNAMODB_TABLE_NAME ?? '';
  },
  get DISPATCH_QUEUE_URL(): string {
    return process.env.DISPATCH_QUEUE_URL ?? '';
  },
  get USER_BASE_URL(): string {
    return process.env.USER_BASE_URL ?? '';
  },
  get WHATSAPP_BASE_URL(): string {
    return process.env.WHATSAPP_BASE_URL ?? '';
  },
  get STAGE(): string {
    return process.env.STAGE ?? process.env.SLS_STAGE ?? '';
  },
  get VENDOR_BASE_URL(): string {
    return process.env.VENDOR_BASE_URL ?? '';
  },
  /** Internal functions of the owner services. Clock rules and workforce checks fail closed without them. */
  get BOOKING_VISIT_AGENDA_FUNCTION(): string {
    return process.env.BOOKING_VISIT_AGENDA_FUNCTION ?? '';
  },
  get STAFF_AVAILABILITY_FUNCTION(): string {
    return process.env.STAFF_AVAILABILITY_FUNCTION ?? '';
  },
  /** Local send times that differ from the defaults, e.g. `C03=18:30,M05=06:00`. */
  get NOTIFICATIONS_SCHEDULE(): string {
    return process.env.NOTIFICATIONS_SCHEDULE ?? '';
  },
  get INTERNAL_SERVICE_TOKEN(): string {
    return process.env.INTERNAL_SERVICE_TOKEN ?? '';
  },
  /** Set when the Expo project requires an access token for sending. */
  expoAccessToken(appId: NotificationApp): string {
    return (
      (appId === NOTIFICATION_APP.PARTNER ? process.env.EXPO_ACCESS_TOKEN_PARTNER : process.env.EXPO_ACCESS_TOKEN_CUSTOMER) ?? ''
    ).trim();
  },
  /** Expo projects whose tokens this app may register. Empty means no token is accepted. */
  expoProjectIds(appId: NotificationApp): string[] {
    return list(appId === NOTIFICATION_APP.PARTNER ? 'EXPO_PROJECT_IDS_PARTNER' : 'EXPO_PROJECT_IDS_CUSTOMER');
  },
};

/** Every flag is off unless it is exactly `true`. */
export const flags = {
  /** Turn source events into inbox items. */
  get ingestEnabled(): boolean {
    return flag('NOTIFICATIONS_INGEST_ENABLED');
  },
  /** Record decisions in logs only: no inbox item and no push. Wins over ingest. */
  get shadowMode(): boolean {
    return flag('NOTIFICATIONS_SHADOW_MODE');
  },
  get pushEnabled(): boolean {
    return flag('NOTIFICATIONS_PUSH_ENABLED');
  },
  get whatsappEnabled(): boolean {
    return flag('NOTIFICATIONS_WHATSAPP_ENABLED');
  },
  isInWhatsAppAudience(userId: string): boolean {
    const audience = list('NOTIFICATIONS_WHATSAPP_AUDIENCE');
    return audience.includes('all') || audience.includes(userId);
  },
  /** Temporary DEV/local override. Production never enables this. */
  get whatsappIntegrationTestMode(): boolean {
    return flag('NOTIFICATIONS_WHATSAPP_INTEGRATION_TEST_MODE') || flag('WHATSAPP_INTEGRATION_TEST_MODE');
  },
  /** Send through Expo. Any other value uses the fake provider, which sends nothing. */
  get livePush(): boolean {
    return (process.env.PUSH_PROVIDER ?? '').trim() === 'expo';
  },
  /** Live pushes reach only the user ids in NOTIFICATIONS_PUSH_AUDIENCE, or everyone when it is `all`. Empty means nobody. */
  isInPushAudience(userId: string): boolean {
    if (!flags.livePush) return true;
    const audience = list('NOTIFICATIONS_PUSH_AUDIENCE');
    return audience.includes('all') || audience.includes(userId);
  },
  get schedulerEnabled(): boolean {
    return flag('NOTIFICATIONS_SCHEDULER_ENABLED');
  },
  /** Daily summaries and reminders. Needs the scheduler too. */
  get clockRulesEnabled(): boolean {
    return flag('NOTIFICATIONS_CLOCK_RULES_ENABLED');
  },
  /** A rule must also be listed here by code, e.g. `C01,C12`. */
  isRuleEnabled(ruleCode: string): boolean {
    return list('NOTIFICATIONS_ENABLED_RULES').includes(ruleCode);
  },
};
