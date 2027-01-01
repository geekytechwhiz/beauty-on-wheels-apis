import { DEFAULT_LOCALE } from './constants';

/** A civil date is written in the reader's language when the text is rendered. */
export type TemplateValue = string | number | { date: string };

export interface NotificationTemplate {
  templateCode: string;
  locale: string;
  version: number;
  title: string;
  body: string;
  /** Names allowed in `{{name}}` placeholders. Rendering fails on any mismatch. */
  variables: readonly string[];
}

type Copy = readonly [title: string, body: string, variables?: readonly string[]];

/**
 * Lock-screen safe copy only: no vendor names, registration numbers, locations, amounts or
 * exact times. ml-IN is added once a fluent reviewer has approved it; until then it falls
 * back to en-IN. The draft Malayalam copy is in docs/push-notifications/malayalam-copy-review.md.
 */
const ENGLISH: Readonly<Record<string, Copy>> = {
  planActivated: ['Your Carish subscription is active!', 'Your car care subscription is ready. View your upcoming wash schedule.'],
  scheduleConfirmed: ['Your wash schedule is ready', 'Your washes are planned. Open the app to see the dates.'],
  washTomorrow: ['Your wash is tomorrow', 'Your car is scheduled for a wash tomorrow. Please make sure we can reach it.'],
  washTomorrowWindow: [
    'Your wash is tomorrow',
    "Your car is scheduled for a wash during tomorrow's {{window}} window.",
    ['window'],
  ],
  washesTomorrow: ['Your washes are tomorrow', '{{count}} washes are scheduled for tomorrow. Please make sure we can reach your cars.', ['count']],
  washStarted: ['Your wash has started', 'Our Carish team has started cleaning your vehicle.'],
  washCompleted: ['Your car is ready!', 'Your wash is complete. View your wash details and rate your experience.'],
  washRescheduled: ['Your wash has moved', 'Your wash is now planned for {{date}}.', ['date']],
  washCancelled: ['Your wash is cancelled', 'One of your washes was cancelled. Open the app to see the details.'],
  vehicleAccessIssue: ['We need your help', 'Our Carish team cannot reach your car. Please open the app to see what to do.'],
  planRenewalDue: ['Your subscription is due for renewal', 'Renew now to keep your upcoming washes.'],
  planSwitchPaymentDue: ['Your new plan is ready to pay for', 'Pay now so your new plan can start as soon as this one ends.'],
  planRenewed: ['Your subscription is renewed', 'Your payment went through and your washes are confirmed.'],
  planPaymentFailed: ['Your payment did not go through', 'Open the app to try the payment again.'],
  planCancelled: ['Your subscription is cancelled', 'Your cancellation is confirmed. Open the app to see the details.'],

  proposalReceived: ['New capacity proposal', 'Review the terms and answer by {{date}}.', ['date']],
  proposalDeadline: ['A proposal is waiting for you', 'Please answer by {{date}}, before it expires.', ['date']],
  commitmentActivated: ['Your commitment is active', 'Your capacity commitment has started. Open the app to see the details.'],
  operationsTomorrow: [
    "Tomorrow's operations",
    'Washes: {{washes}} (Morning {{morning}}, Night {{night}}, Weekend {{weekend}}). Communities: {{communities}}. ' +
      'Crews: {{crews}}. Without a crew: {{unassigned}}. People not confirmed: {{unconfirmed}}.',
    ['washes', 'morning', 'night', 'weekend', 'communities', 'crews', 'unassigned', 'unconfirmed'],
  ],
  operationsToday: [
    "Today's operations",
    'Washes: {{washes}} (Morning {{morning}}, Night {{night}}, Weekend {{weekend}}). Communities: {{communities}}. ' +
      'Crews: {{crews}}. Without a crew: {{unassigned}}.',
    ['washes', 'morning', 'night', 'weekend', 'communities', 'crews', 'unassigned'],
  ],
  // For vendors whose windows are not simply morning, night or weekend.
  operationsTomorrowTotal: [
    "Tomorrow's operations",
    'Washes: {{washes}}. Communities: {{communities}}. Crews: {{crews}}. Without a crew: {{unassigned}}. ' +
      'People not confirmed: {{unconfirmed}}.',
    ['washes', 'communities', 'crews', 'unassigned', 'unconfirmed'],
  ],
  operationsTodayTotal: [
    "Today's operations",
    'Washes: {{washes}}. Communities: {{communities}}. Crews: {{crews}}. Without a crew: {{unassigned}}.',
    ['washes', 'communities', 'crews', 'unassigned'],
  ],
  staffUnavailable: ['A crew member is unavailable', 'Someone with scheduled work is unavailable on {{date}}. Check the crew.', ['date']],
  crewUnderstaffed: ['A crew needs more people', 'A crew does not have enough people for its work on {{date}}.', ['date']],
  capacityShortage: ['Not enough capacity', 'A crew has more work than it can do on {{date}}. Review the plan.', ['date']],
  washesUnassigned: ['Washes without a crew', 'Washes on {{date}} that still need a crew: {{count}}.', ['count', 'date']],
  issueReported: ['A crew reported an issue', 'Open the app to see the issue and respond.'],
  qualityCaseOpened: ['A wash needs your attention', 'A quality concern was opened for a completed wash.'],

  availabilityRequest: ['Are you available tomorrow?', 'Please confirm your availability for tomorrow.'],
  availabilityReminder: ['Please confirm your availability', 'We still need your answer for tomorrow.'],
  workTomorrow: ["Tomorrow's work", 'Washes planned for your crew: {{count}}. Open the app to see the plan.', ['count']],
  workToday: ["Today's work", 'Washes planned for your crew: {{count}}. Open the app to start.', ['count']],
  windowStarting: ['Your work starts soon', 'Washes in your {{window}} window: {{count}}.', ['window', 'count']],
  workStarting: ['Your work starts soon', 'Washes starting soon for your crew: {{count}}.', ['count']],
  crewWorkChanged: ['Your schedule has changed', 'Work for your crew on {{date}} was updated.', ['date']],
  crewWorkRemoved: ['Work was taken off your schedule', 'Some work for your crew on {{date}} was moved or cancelled.', ['date']],
  issueActionRequested: ['Reply needed on your issue', 'Open the issue you reported to see what is needed.'],
  issueResolved: ['Your issue is resolved', 'Open the issue you reported to see the outcome.'],
};

const TEMPLATES: readonly NotificationTemplate[] = Object.entries(ENGLISH).map(
  ([templateCode, [title, body, variables = []]]) => ({
    templateCode, locale: 'en-IN', version: 1, title, body, variables,
  }),
);

const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g;

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

/** Whether reading a recipient's language could change the text at all. */
export function hasTranslations(templates: readonly NotificationTemplate[] = TEMPLATES): boolean {
  return templates.some((template) => template.locale !== DEFAULT_LOCALE);
}

export function findTemplate(
  templateCode: string,
  locale: string | undefined,
  templates: readonly NotificationTemplate[] = TEMPLATES,
): NotificationTemplate {
  const language = locale?.split('-')[0].toLowerCase();
  const latest = (matches: (template: NotificationTemplate) => boolean) =>
    templates
      .filter((template) => template.templateCode === templateCode && matches(template))
      .sort((a, b) => b.version - a.version)[0];
  const template =
    (language ? latest((item) => item.locale.split('-')[0] === language) : undefined) ??
    latest((item) => item.locale === DEFAULT_LOCALE);
  if (!template) throw new TemplateError(`No template for ${templateCode}`);
  return template;
}

function text(value: TemplateValue | undefined, locale: string): string {
  if (value === undefined) return '';
  if (typeof value !== 'object') return String(value).trim();
  const instant = Date.parse(`${value.date}T00:00:00Z`);
  if (Number.isNaN(instant)) return '';
  return new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(instant);
}

export function renderTemplate(
  template: NotificationTemplate,
  variables: Readonly<Record<string, TemplateValue>> = {},
): { title: string; body: string } {
  const allowed = new Set(template.variables);
  const unexpected = Object.keys(variables).filter((name) => !allowed.has(name));
  if (unexpected.length > 0) throw new TemplateError(`Unexpected variables: ${unexpected.join(', ')}`);

  const fill = (copy: string) =>
    copy.replace(PLACEHOLDER, (_match, name: string) => {
      const value = allowed.has(name) ? text(variables[name], template.locale) : '';
      if (!value) throw new TemplateError(`Missing variable ${name} in ${template.templateCode}`);
      return value;
    });
  return { title: fill(template.title), body: fill(template.body) };
}
