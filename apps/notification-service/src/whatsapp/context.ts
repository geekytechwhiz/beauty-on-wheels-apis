import { DEFAULT_LOCALE, DEFAULT_TIMEZONE } from '../domain/constants';
import { civilDate } from '../domain/civil-time';
import type { NotificationPlan } from '../domain/rules';
import type { TemplateValue } from '../domain/templates';

export interface CanonicalNotificationContext {
  customerName?: string;
  staffName?: string;
  packageName?: string;
  vehicleNumber?: string;
  serviceName?: string;
  visitDate?: string;
  formattedVisitDate?: string;
  visitWindow?: string;
  communityName?: string;
  confirmationNumber?: string;
  formattedActivationDate?: string;
  formattedRenewalDate?: string;
  formattedCancellationDate?: string;
  amount?: string;
  washCount?: string;
  requiredAction?: string;
  paymentAction?: string;
  reference?: string;
  issueSummary?: string;
  serviceWindow?: string;
  visitId?: string;
  planId?: string;
}

export function formatCivilDate(date: string, locale = DEFAULT_LOCALE): string {
  const instant = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(instant)) return date;
  return new Intl.DateTimeFormat(locale, { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(instant);
}

export function buildCanonicalContext(input: {
  plan: NotificationPlan;
  recipientName?: string;
  eventTimestamp: string;
  payload?: unknown;
}): Record<string, string> {
  const payload = (input.payload ?? {}) as Record<string, unknown>;
  const variables = input.plan.variables ?? {};
  const date = firstDate(variables, payload, input.eventTimestamp);
  const context: CanonicalNotificationContext = {
    customerName: input.recipientName,
    staffName: input.recipientName,
    packageName: stringOf(payload.packageName) ?? 'Car care subscription',
    serviceName: stringOf(payload.serviceName) ?? 'Car wash schedule',
    visitDate: date,
    formattedVisitDate: date ? formatCivilDate(date) : undefined,
    visitWindow: windowOf(variables, payload),
    communityName: stringOf(payload.communityName) ?? stringOf(payload.communityId),
    confirmationNumber: stringOf(payload.planId) ?? stringOf(payload.visitId) ?? String(input.plan.facts[0] ?? ''),
    formattedActivationDate: formatInstant(stringOf(payload.activatedAt) ?? input.eventTimestamp),
    formattedRenewalDate: formatInstant(stringOf(payload.cycleStartDate) ?? stringOf(payload.payBy) ?? input.eventTimestamp),
    formattedCancellationDate: formatInstant(stringOf(payload.effectiveDate) ?? stringOf(payload.requestedAt) ?? input.eventTimestamp),
    amount: stringOf(payload.amount) ?? stringOf(payload.amountMinor),
    washCount: numberOf(variables.washes) ?? numberOf(variables.count),
    requiredAction: 'Open the Carish app to see what is needed',
    paymentAction: 'Open the Carish app to retry payment',
    reference: stringOf(payload.paymentId) ?? stringOf(payload.planId),
    issueSummary: stringOf(payload.issueType) ?? 'Operational exception',
    serviceWindow: windowOf(variables, payload),
    visitId: stringOf(payload.visitId),
    planId: stringOf(payload.planId),
    vehicleNumber: stringOf(payload.vehicleNumber),
  };
  return Object.fromEntries(
    Object.entries(context).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== ''),
  );
}

function firstDate(
  variables: Record<string, TemplateValue>,
  payload: Record<string, unknown>,
  timestamp: string,
): string | undefined {
  if (typeof variables.date === 'object' && variables.date?.date) return variables.date.date;
  if (typeof payload.firstServiceDate === 'string') return payload.firstServiceDate;
  if (typeof payload.serviceDate === 'string') return payload.serviceDate;
  if (typeof payload.date === 'string') return payload.date;
  if (typeof payload.previousServiceDate === 'string') return payload.previousServiceDate;
  if (typeof payload.completedAt === 'string' && payload.completedAt.length >= 10) {
    return civilDate(new Date(payload.completedAt), DEFAULT_TIMEZONE);
  }
  return civilDate(new Date(timestamp), DEFAULT_TIMEZONE);
}

function windowOf(variables: Record<string, TemplateValue>, payload: Record<string, unknown>): string | undefined {
  if (typeof variables.window === 'string') return variables.window;
  if (typeof payload.windowId === 'string') return payload.windowId;
  return undefined;
}

function formatInstant(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatCivilDate(value);
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return formatCivilDate(civilDate(new Date(parsed)));
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberOf(value: TemplateValue | undefined): string | undefined {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string' && value.trim()) return value;
  return undefined;
}
