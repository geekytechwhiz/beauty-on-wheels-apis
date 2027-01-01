import {
  CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE,
  CAPACITY_PROPOSAL_SENT_EVENT_TYPE,
  CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE,
  CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE,
  CUSTOMER_PLAN_CANCELLED_EVENT_TYPE,
  CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE,
  CUSTOMER_PLAN_RENEWED_EVENT_TYPE,
  CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE,
  PACKAGE_VISIT_CANCELLED_EVENT_TYPE,
  PACKAGE_VISIT_COMPLETED_EVENT_TYPE,
  PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE,
  PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE,
  PACKAGE_VISIT_STARTED_EVENT_TYPE,
  QUALITY_CASE_OPENED_EVENT_TYPE,
  STAFF_AVAILABILITY_CHANGED_EVENT_TYPE,
  VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE,
  VISIT_ISSUE_REPORTED_EVENT_TYPE,
  VISIT_ISSUE_UPDATED_EVENT_TYPE,
  type CapacityProposalClosedPayload,
  type CapacityProposalSentPayload,
  type CapacityShortfallDetectedPayload,
  type CustomerPlanActivatedPayload,
  type CustomerPlanCancelledPayload,
  type CustomerPlanPaymentFailedPayload,
  type CustomerPlanRenewalDuePayload,
  type CustomerPlanRenewedPayload,
  type CustomerPlanSwitchPaymentDuePayload,
  type PackageVisitCancelledPayload,
  type PackageVisitCompletedPayload,
  type PackageVisitCrewAssignmentChangedPayload,
  type PackageVisitRescheduledPayload,
  type PackageVisitStartedPayload,
  type QualityCaseChangePayload,
  type StaffAvailabilityChangedPayload,
  type VendorCommitmentEventPayload,
  type VisitIssueReportedPayload,
  type VisitIssueUpdatedPayload,
} from '@api-hub/event-platform';

import { civilDate } from './civil-time';
import {
  NOTIFICATION_CATEGORY,
  NOTIFICATION_PRIORITY,
  ROUTE_KEY,
  SUPPRESSION_REASON,
  type NotificationCategory,
  type NotificationPriority,
  type RouteKey,
  type SuppressionReason,
} from './constants';
import type { TemplateValue } from './templates';

const HOUR_SECONDS = 60 * 60;
const DAY_SECONDS = 24 * HOUR_SECONDS;

export interface NotificationTarget {
  routeKey: RouteKey;
  resourceId?: string;
  secondaryId?: string;
}

/** Who is told. The people behind a vendor or crew are looked up when the rule runs. */
export type Recipient =
  | { kind: 'customer'; userId: string }
  | { kind: 'managers'; vendorId: string }
  | { kind: 'crew'; vendorId: string; crewId: string }
  | { kind: 'staff'; vendorId: string; staffId: string }
  | { kind: 'staffUser'; vendorId: string; userId: string };

/** Notifications with the same key are about the same subject. A higher `order` replaces a lower one. */
export interface NotificationThread {
  key: string;
  order: number;
  subjects?: string[];
}

export interface NotificationPlan {
  recipient: Recipient;
  /** Identity of the business fact for one recipient. The same facts never notify twice. */
  facts: Array<string | number>;
  thread?: NotificationThread;
  target: NotificationTarget;
  variables?: Record<string, TemplateValue>;
  /** Overrides the rule's template, for example to change the wording of an update. */
  templateCode?: string;
  actionRequired?: boolean;
  /** The push is worthless after this instant, whatever the rule's TTL says. */
  pushExpiresAt?: string;
  /** Tells the recipient's work that must exist for this to be sent. Checked against Booking. */
  requiresWork?: { vendorId: string; date: string; staffId: string };
}

export interface NotificationRule<TPayload = unknown> {
  ruleCode: string;
  /** The owner event that triggers the rule. Absent on rules driven by the clock. */
  eventType?: string;
  category: NotificationCategory;
  priority: NotificationPriority;
  templateCode: string;
  actionRequired: boolean;
  /** A push older than this is not sent. The inbox item is kept for the retention period. */
  pushTtlSeconds: number;
  /** Hold the push until quiet hours end. The inbox item is written immediately. */
  respectsQuietHours: boolean;
  /** Inbox item without a push. */
  inboxOnly?: boolean;
  plan?(payload: TPayload, now: Date): NotificationPlan | SuppressionReason;
}

export const THREAD = {
  planBilling: (planId: string) => `planBilling:${planId}`,
  visit: (visitId: string) => `visit:${visitId}`,
  /** The reminder a customer gets for all washes of one day. */
  washDay: (customerId: string, date: string) => `washDay:${customerId}:${date}`,
  issue: (issueId: string) => `issue:${issueId}`,
  issueReply: (issueId: string) => `issueReply:${issueId}`,
  qualityCase: (caseId: string) => `qualityCase:${caseId}`,
  proposal: (proposalId: string) => `proposal:${proposalId}`,
  shortfall: (conflictId: string) => `shortfall:${conflictId}`,
  availabilityRequest: (staffId: string, date: string) => `availabilityRequest:${staffId}:${date}`,
  staffUnavailable: (staffId: string, date: string) => `staffUnavailable:${staffId}:${date}`,
};

const at = (iso: string) => Date.parse(iso);
const customer = (userId: string): Recipient => ({ kind: 'customer', userId });
const managers = (vendorId: string): Recipient => ({ kind: 'managers', vendorId });

type RuleShape = Pick<NotificationRule, 'category' | 'priority' | 'actionRequired' | 'pushTtlSeconds' | 'respectsQuietHours'>;
const subscription: RuleShape = {
  category: NOTIFICATION_CATEGORY.SUBSCRIPTIONS,
  priority: NOTIFICATION_PRIORITY.HIGH,
  actionRequired: false,
  pushTtlSeconds: DAY_SECONDS,
  respectsQuietHours: true,
};
const wash: RuleShape = { ...subscription, category: NOTIFICATION_CATEGORY.WASHES };
const manager = (category: NotificationCategory, over: Partial<RuleShape> = {}): RuleShape => ({
  ...subscription,
  category,
  ...over,
});
/** A crew change can be for the next morning, so it is not held overnight. */
const crewWork: RuleShape = { ...wash, category: NOTIFICATION_CATEGORY.WORK, respectsQuietHours: false };

function rule<TPayload>(definition: NotificationRule<TPayload>): NotificationRule<never> {
  return definition as NotificationRule<never>;
}

const billing = (payload: { planId: string; customerId: string }, order: number) => ({
  recipient: customer(payload.customerId),
  thread: { key: THREAD.planBilling(payload.planId), order },
  target: { routeKey: ROUTE_KEY.CUSTOMER_PLAN, resourceId: payload.planId },
});

const visitNews = (payload: { visitId: string; planId: string; customerId: string; aggregateVersion: number }) => ({
  recipient: customer(payload.customerId),
  facts: [payload.visitId, payload.aggregateVersion],
  thread: { key: THREAD.visit(payload.visitId), order: payload.aggregateVersion },
  target: { routeKey: ROUTE_KEY.CUSTOMER_VISIT, resourceId: payload.visitId, secondaryId: payload.planId },
});

const CUSTOMER_ACCESS_ISSUES: readonly string[] = ['accessProblem', 'customerUnavailable'];
/** A shortage that moved by less than this is the same shortage. */
const SHORTFALL_STEP_MINUTES = 30;

/**
 * Event rules. `vendorId` in customer events is never copied into a customer notification.
 * Rule codes match docs/push-notifications/business-notifications-gap-matrix.md.
 */
const EVENT_RULES: readonly NotificationRule<never>[] = [
  rule<CustomerPlanActivatedPayload>({
    ...subscription,
    ruleCode: 'C01',
    eventType: CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE,
    templateCode: 'planActivated',
    plan: (payload) => ({ ...billing(payload, at(payload.activatedAt)), facts: [payload.planId] }),
  }),
  rule<CustomerPlanActivatedPayload>({
    ...wash,
    priority: NOTIFICATION_PRIORITY.NORMAL,
    ruleCode: 'C02',
    eventType: CUSTOMER_PLAN_ACTIVATED_EVENT_TYPE,
    templateCode: 'scheduleConfirmed',
    // C01 pushes at the same moment, so the schedule is a second inbox item, not a second push.
    inboxOnly: true,
    plan: (payload) =>
      // Some legacy plans are activated before their washes have dates.
      payload.visitCount > 0 && (payload.capacityEngine === 'v2' || payload.firstServiceDate)
        ? {
            recipient: customer(payload.customerId),
            facts: [payload.planId],
            target: { routeKey: ROUTE_KEY.CUSTOMER_UPCOMING_WASHES },
          }
        : SUPPRESSION_REASON.NOT_APPLICABLE,
  }),
  rule<PackageVisitStartedPayload>({
    ...wash,
    ruleCode: 'C04',
    eventType: PACKAGE_VISIT_STARTED_EVENT_TYPE,
    templateCode: 'washStarted',
    pushTtlSeconds: HOUR_SECONDS,
    plan: visitNews,
  }),
  rule<PackageVisitCompletedPayload>({
    ...wash,
    ruleCode: 'C05',
    eventType: PACKAGE_VISIT_COMPLETED_EVENT_TYPE,
    templateCode: 'washCompleted',
    plan: (payload) => ({
      ...visitNews(payload),
      facts: [payload.visitId],
      target: { routeKey: ROUTE_KEY.CUSTOMER_VISIT_REVIEW, resourceId: payload.visitId, secondaryId: payload.planId },
    }),
  }),
  rule<PackageVisitRescheduledPayload>({
    ...wash,
    ruleCode: 'C06',
    eventType: PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE,
    templateCode: 'washRescheduled',
    plan: (payload) => ({ ...visitNews(payload), variables: { date: { date: payload.serviceDate } } }),
  }),
  rule<PackageVisitCancelledPayload>({
    ...wash,
    ruleCode: 'C07',
    eventType: PACKAGE_VISIT_CANCELLED_EVENT_TYPE,
    templateCode: 'washCancelled',
    plan: visitNews,
  }),
  rule<VisitIssueReportedPayload>({
    ...wash,
    category: NOTIFICATION_CATEGORY.SUPPORT,
    priority: NOTIFICATION_PRIORITY.CRITICAL,
    ruleCode: 'C08',
    eventType: VISIT_ISSUE_REPORTED_EVENT_TYPE,
    templateCode: 'vehicleAccessIssue',
    actionRequired: true,
    // The crew is waiting at the car.
    respectsQuietHours: false,
    pushTtlSeconds: 2 * HOUR_SECONDS,
    plan: (payload) =>
      payload.customerId && payload.visitId && CUSTOMER_ACCESS_ISSUES.includes(payload.issueType)
        ? {
            recipient: customer(payload.customerId),
            facts: [payload.issueId],
            thread: { key: THREAD.issue(payload.issueId), order: payload.aggregateVersion },
            target: { routeKey: ROUTE_KEY.CUSTOMER_VISIT, resourceId: payload.visitId, secondaryId: payload.planId },
          }
        : SUPPRESSION_REASON.NOT_APPLICABLE,
  }),
  rule<CustomerPlanRenewalDuePayload>({
    ...subscription,
    ruleCode: 'C09',
    eventType: CUSTOMER_PLAN_RENEWAL_DUE_EVENT_TYPE,
    templateCode: 'planRenewalDue',
    actionRequired: true,
    plan: (payload, now) =>
      now.toISOString() < payload.payBy
        ? {
            ...billing(payload, at(payload.occurredAt)),
            facts: [payload.planId, payload.billingCycle],
            pushExpiresAt: payload.payBy,
          }
        : SUPPRESSION_REASON.NOT_ACTIONABLE,
  }),
  rule<CustomerPlanRenewedPayload>({
    ...subscription,
    ruleCode: 'C10',
    eventType: CUSTOMER_PLAN_RENEWED_EVENT_TYPE,
    templateCode: 'planRenewed',
    plan: (payload) => ({ ...billing(payload, at(payload.occurredAt)), facts: [payload.planId, payload.billingCycle] }),
  }),
  rule<CustomerPlanPaymentFailedPayload>({
    ...subscription,
    category: NOTIFICATION_CATEGORY.PAYMENTS,
    ruleCode: 'C11',
    eventType: CUSTOMER_PLAN_PAYMENT_FAILED_EVENT_TYPE,
    templateCode: 'planPaymentFailed',
    actionRequired: true,
    plan: (payload) => ({
      ...billing(payload, at(payload.occurredAt)),
      facts: [payload.planId, payload.paymentId],
      target: { routeKey: ROUTE_KEY.CUSTOMER_PLAN_PAYMENT, resourceId: payload.planId },
    }),
  }),
  rule<CustomerPlanCancelledPayload>({
    ...subscription,
    ruleCode: 'C12',
    eventType: CUSTOMER_PLAN_CANCELLED_EVENT_TYPE,
    templateCode: 'planCancelled',
    plan: (payload) => ({ ...billing(payload, at(payload.requestedAt)), facts: [payload.planId] }),
  }),
  rule<CustomerPlanSwitchPaymentDuePayload>({
    ...subscription,
    ruleCode: 'C13',
    eventType: CUSTOMER_PLAN_SWITCH_PAYMENT_DUE_EVENT_TYPE,
    templateCode: 'planSwitchPaymentDue',
    actionRequired: true,
    plan: (payload) => ({ ...billing(payload, at(payload.occurredAt)), facts: [payload.planId, payload.requestedAt] }),
  }),

  rule<CapacityProposalSentPayload>({
    ...manager(NOTIFICATION_CATEGORY.PROPOSALS, { actionRequired: true, pushTtlSeconds: 3 * DAY_SECONDS }),
    ruleCode: 'M01',
    eventType: CAPACITY_PROPOSAL_SENT_EVENT_TYPE,
    templateCode: 'proposalReceived',
    plan: (payload, now) =>
      now.toISOString() < payload.responseDeadline
        ? { ...proposalNews(payload), pushExpiresAt: payload.responseDeadline }
        : SUPPRESSION_REASON.NOT_ACTIONABLE,
  }),
  rule<VendorCommitmentEventPayload>({
    ...manager(NOTIFICATION_CATEGORY.CAPACITY),
    ruleCode: 'M03',
    eventType: VENDOR_COMMITMENT_ACTIVATED_EVENT_TYPE,
    templateCode: 'commitmentActivated',
    plan: (payload) => ({
      recipient: managers(payload.vendorId),
      facts: [payload.commitmentId],
      target: { routeKey: ROUTE_KEY.MANAGER_COMMITMENT, resourceId: payload.commitmentId },
    }),
  }),
  rule<StaffAvailabilityChangedPayload>({
    ...manager(NOTIFICATION_CATEGORY.WORKFORCE, { actionRequired: true, respectsQuietHours: false, pushTtlSeconds: 12 * HOUR_SECONDS }),
    ruleCode: 'M06',
    eventType: STAFF_AVAILABILITY_CHANGED_EVENT_TYPE,
    templateCode: 'staffUnavailable',
    plan: (payload, now) => {
      if (payload.status !== 'unavailable') return SUPPRESSION_REASON.NOT_APPLICABLE;
      if (payload.date < civilDate(now)) return SUPPRESSION_REASON.NOT_ACTIONABLE;
      return {
        recipient: managers(payload.vendorId),
        facts: [payload.staffId, payload.date, payload.aggregateVersion],
        thread: { key: THREAD.staffUnavailable(payload.staffId, payload.date), order: payload.aggregateVersion },
        target: { routeKey: ROUTE_KEY.MANAGER_WORKFORCE, resourceId: payload.date },
        variables: { date: { date: payload.date } },
        requiresWork: { vendorId: payload.vendorId, date: payload.date, staffId: payload.staffId },
      };
    },
  }),
  rule<CapacityShortfallDetectedPayload>({
    ...manager(NOTIFICATION_CATEGORY.CAPACITY, { actionRequired: true, priority: NOTIFICATION_PRIORITY.CRITICAL }),
    ruleCode: 'M08',
    eventType: CAPACITY_SHORTFALL_DETECTED_EVENT_TYPE,
    templateCode: 'capacityShortage',
    plan: (payload, now) =>
      payload.date < civilDate(now)
        ? SUPPRESSION_REASON.NOT_ACTIONABLE
        : {
            recipient: managers(payload.vendorId),
            facts: [payload.conflictId, Math.ceil(payload.shortfallMinutes / SHORTFALL_STEP_MINUTES)],
            thread: { key: THREAD.shortfall(payload.conflictId), order: at(payload.detectedAt) },
            target: { routeKey: ROUTE_KEY.MANAGER_CAPACITY, resourceId: payload.date },
            variables: { date: { date: payload.date } },
          },
  }),
  rule<VisitIssueReportedPayload>({
    ...manager(NOTIFICATION_CATEGORY.ISSUES, {
      actionRequired: true, priority: NOTIFICATION_PRIORITY.CRITICAL, respectsQuietHours: false,
    }),
    ruleCode: 'M10',
    eventType: VISIT_ISSUE_REPORTED_EVENT_TYPE,
    templateCode: 'issueReported',
    plan: (payload) =>
      // The manager does not need to be told about an issue they or an administrator raised.
      payload.reporterRole === 'crew'
        ? {
            recipient: managers(payload.vendorId),
            facts: [payload.issueId],
            thread: { key: THREAD.issue(payload.issueId), order: payload.aggregateVersion },
            target: { routeKey: ROUTE_KEY.MANAGER_ISSUE, resourceId: payload.issueId, secondaryId: payload.visitId },
          }
        : SUPPRESSION_REASON.NOT_APPLICABLE,
  }),
  rule<QualityCaseChangePayload>({
    ...manager(NOTIFICATION_CATEGORY.ISSUES, { actionRequired: true }),
    ruleCode: 'M10',
    eventType: QUALITY_CASE_OPENED_EVENT_TYPE,
    templateCode: 'qualityCaseOpened',
    plan: (payload) =>
      payload.origin === 'live'
        ? {
            recipient: managers(payload.vendorId),
            facts: ['qualityCase', payload.caseId],
            thread: { key: THREAD.qualityCase(payload.caseId), order: payload.aggregateVersion },
            target: { routeKey: ROUTE_KEY.MANAGER_VISIT, resourceId: payload.visitId, secondaryId: payload.planId },
          }
        : SUPPRESSION_REASON.REPLAY,
  }),

  rule<PackageVisitCrewAssignmentChangedPayload>({
    ...crewWork,
    ruleCode: 'S05',
    eventType: PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE,
    templateCode: 'crewWorkChanged',
    plan: (payload, now) => {
      if (!payload.crewId || !payload.serviceDate) return SUPPRESSION_REASON.NOT_APPLICABLE;
      // Work given out by the default-crew rule is reported in the daily workload.
      if (payload.cause === 'automatic') return SUPPRESSION_REASON.CONSOLIDATED;
      return crewChange(payload, payload.crewId, payload.serviceDate, payload.changeGroupId, now);
    },
  }),
  rule<PackageVisitRescheduledPayload>({
    ...crewWork,
    ruleCode: 'S05',
    eventType: PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE,
    templateCode: 'crewWorkChanged',
    plan: (payload, now) =>
      // With a new crew, CrewAssignmentChanged tells both crews.
      payload.crewId && payload.crewId === payload.previousCrewId
        ? crewChange(payload, payload.crewId, payload.serviceDate, `${payload.visitId}:${payload.aggregateVersion}`, now)
        : SUPPRESSION_REASON.NOT_APPLICABLE,
  }),
  rule<PackageVisitCrewAssignmentChangedPayload>({
    ...crewWork,
    ruleCode: 'S06',
    eventType: PACKAGE_VISIT_CREW_ASSIGNMENT_CHANGED_EVENT_TYPE,
    templateCode: 'crewWorkRemoved',
    plan: (payload, now) =>
      payload.previousCrewId && payload.serviceDate
        ? crewChange(payload, payload.previousCrewId, payload.serviceDate, payload.changeGroupId, now)
        : SUPPRESSION_REASON.NOT_APPLICABLE,
  }),
  rule<PackageVisitCancelledPayload>({
    ...crewWork,
    ruleCode: 'S06',
    eventType: PACKAGE_VISIT_CANCELLED_EVENT_TYPE,
    templateCode: 'crewWorkRemoved',
    plan: (payload, now) =>
      payload.previousCrewId && payload.previousServiceDate
        ? crewChange(payload, payload.previousCrewId, payload.previousServiceDate, payload.visitId, now)
        : SUPPRESSION_REASON.NOT_APPLICABLE,
  }),
  rule<VisitIssueUpdatedPayload>({
    ...crewWork,
    category: NOTIFICATION_CATEGORY.ISSUES,
    ruleCode: 'S08',
    eventType: VISIT_ISSUE_UPDATED_EVENT_TYPE,
    templateCode: 'issueActionRequested',
    plan: (payload) => {
      const asked = payload.change === 'actionRequested';
      if (payload.reporterRole !== 'crew' || (!asked && payload.change !== 'resolved')) {
        return SUPPRESSION_REASON.NOT_APPLICABLE;
      }
      return {
        recipient: { kind: 'staffUser', vendorId: payload.vendorId, userId: payload.reporterUserId },
        facts: [payload.issueId, payload.aggregateVersion],
        thread: { key: THREAD.issueReply(payload.issueId), order: payload.aggregateVersion },
        target: { routeKey: ROUTE_KEY.CREW_ISSUE, resourceId: payload.issueId, secondaryId: payload.visitId },
        ...(asked ? {} : { templateCode: 'issueResolved' }),
        actionRequired: asked,
      };
    },
  }),
];

function proposalNews(payload: CapacityProposalSentPayload) {
  return {
    recipient: managers(payload.vendorId),
    facts: [payload.proposalId, payload.aggregateVersion],
    thread: { key: THREAD.proposal(payload.proposalId), order: payload.aggregateVersion },
    target: { routeKey: ROUTE_KEY.MANAGER_PROPOSAL, resourceId: payload.proposalId },
    variables: { date: { date: civilDate(new Date(payload.responseDeadline)) } },
  };
}

/** One notification per crew, date and action, however many visits the action moved. */
function crewChange(
  payload: { vendorId: string },
  crewId: string,
  date: string,
  changeGroupId: string,
  now: Date,
): NotificationPlan | SuppressionReason {
  if (date < civilDate(now)) return SUPPRESSION_REASON.NOT_ACTIONABLE;
  return {
    recipient: { kind: 'crew', vendorId: payload.vendorId, crewId },
    facts: [changeGroupId, crewId, date],
    target: { routeKey: ROUTE_KEY.CREW_SCHEDULE, resourceId: date },
    variables: { date: { date } },
  };
}

/** Clock-driven rules. The schedule service decides when they run and what they say. */
const workforce = manager(NOTIFICATION_CATEGORY.WORKFORCE, { actionRequired: true, pushTtlSeconds: 4 * HOUR_SECONDS });
const crewDaily: RuleShape = { ...crewWork, priority: NOTIFICATION_PRIORITY.NORMAL, pushTtlSeconds: 4 * HOUR_SECONDS };
const crewAvailability: RuleShape = {
  ...crewDaily, category: NOTIFICATION_CATEGORY.AVAILABILITY, priority: NOTIFICATION_PRIORITY.HIGH, actionRequired: true,
};
export const PROPOSAL_REMINDER_RULE_CODE = 'M02';
const CLOCK_RULES: readonly NotificationRule<never>[] = [
  rule({ ...wash, ruleCode: 'C03', templateCode: 'washTomorrow', pushTtlSeconds: 2 * HOUR_SECONDS }),
  rule<CapacityProposalSentPayload>({
    ...manager(NOTIFICATION_CATEGORY.PROPOSALS, { actionRequired: true }),
    ruleCode: PROPOSAL_REMINDER_RULE_CODE,
    templateCode: 'proposalDeadline',
    plan: (payload) => ({ ...proposalNews(payload), pushExpiresAt: payload.responseDeadline }),
  }),
  rule({ ...manager(NOTIFICATION_CATEGORY.OPERATIONS, { pushTtlSeconds: 4 * HOUR_SECONDS }), ruleCode: 'M04', templateCode: 'operationsTomorrow' }),
  rule({
    ...manager(NOTIFICATION_CATEGORY.OPERATIONS, { respectsQuietHours: false, pushTtlSeconds: 4 * HOUR_SECONDS }),
    ruleCode: 'M05', templateCode: 'operationsToday',
  }),
  rule({ ...workforce, ruleCode: 'M07', templateCode: 'crewUnderstaffed' }),
  rule({ ...workforce, category: NOTIFICATION_CATEGORY.OPERATIONS, ruleCode: 'M09', templateCode: 'washesUnassigned' }),
  rule({ ...crewAvailability, ruleCode: 'S01', templateCode: 'availabilityRequest' }),
  rule({ ...crewAvailability, ruleCode: 'S02', templateCode: 'availabilityReminder' }),
  rule({ ...crewDaily, ruleCode: 'S03', templateCode: 'workTomorrow' }),
  rule({ ...crewDaily, ruleCode: 'S04', templateCode: 'workToday' }),
  rule({ ...crewDaily, priority: NOTIFICATION_PRIORITY.HIGH, ruleCode: 'S07', templateCode: 'windowStarting', pushTtlSeconds: HOUR_SECONDS }),
];

export const NOTIFICATION_RULES: readonly NotificationRule<never>[] = [...EVENT_RULES, ...CLOCK_RULES];

export function rulesForEvent(eventType: string): NotificationRule[] {
  return EVENT_RULES.filter((candidate) => candidate.eventType === eventType) as NotificationRule[];
}

export function clockRule(ruleCode: string): NotificationRule {
  const found = CLOCK_RULES.find((candidate) => candidate.ruleCode === ruleCode);
  if (!found) throw new Error(`No clock rule ${ruleCode}`);
  return found as NotificationRule;
}

export interface ThreadClosure {
  key: string;
  order: number;
  onlySubject?: string;
}

/** Owner events that finish a task, so its notification stops asking for action. */
export function closuresForEvent(eventType: string, payload: unknown): ThreadClosure[] {
  switch (eventType) {
    case VISIT_ISSUE_UPDATED_EVENT_TYPE: {
      const change = payload as VisitIssueUpdatedPayload;
      return change.change === 'resolved' ? [{ key: THREAD.issue(change.issueId), order: change.aggregateVersion }] : [];
    }
    case CAPACITY_PROPOSAL_CLOSED_EVENT_TYPE: {
      const closed = payload as CapacityProposalClosedPayload;
      return [{ key: THREAD.proposal(closed.proposalId), order: closed.aggregateVersion }];
    }
    case STAFF_AVAILABILITY_CHANGED_EVENT_TYPE: {
      const declared = payload as StaffAvailabilityChangedPayload;
      return [
        { key: THREAD.availabilityRequest(declared.staffId, declared.date), order: at(declared.occurredAt) },
        ...(declared.status === 'available'
          ? [{ key: THREAD.staffUnavailable(declared.staffId, declared.date), order: declared.aggregateVersion }]
          : []),
      ];
    }
    case PACKAGE_VISIT_RESCHEDULED_EVENT_TYPE:
    case PACKAGE_VISIT_CANCELLED_EVENT_TYPE: {
      const moved = payload as PackageVisitRescheduledPayload | PackageVisitCancelledPayload;
      // The day's reminder still holds for the customer's other washes on that date.
      return moved.previousServiceDate
        ? [{
            key: THREAD.washDay(moved.customerId, moved.previousServiceDate),
            order: at(moved.occurredAt),
            onlySubject: moved.visitId,
          }]
        : [];
    }
    default:
      return [];
  }
}
