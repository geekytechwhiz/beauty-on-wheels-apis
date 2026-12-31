import { randomUUID } from 'crypto';

import { CAPACITY_PROPOSAL_SENT_EVENT_TYPE, type CapacityProposalSentPayload } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';

import { flags } from '../configs/env.config';
import { MAX_EVENT_AGE_HOURS, SUPPRESSION_REASON, type SuppressionReason } from '../domain/constants';
import { businessKey, type InboxScope } from '../domain/keys';
import {
  PROPOSAL_REMINDER_RULE_CODE,
  closuresForEvent,
  rulesForEvent,
  type NotificationPlan,
  type NotificationRule,
} from '../domain/rules';
import { findTemplate, hasTranslations, renderTemplate } from '../domain/templates';
import { UserPreferencesClient } from '../integrations/internal-http.client';
import { getInboxRepository, type InboxRepository } from '../repositories/inbox.repository';
import { getScheduleRepository, type ScheduleRepository } from '../repositories/schedule.repository';
import { getRecipientDirectory, type RecipientDirectory } from './recipient-directory.service';
import { RelayService } from './relay.service';
import { getWhatsAppDispatchService, type WhatsAppDispatchService } from '../whatsapp/dispatch.service';

const logger = createLogger({ service: 'notification-ingest-service', redactPII: true });
const HOUR_MS = 60 * 60 * 1000;
const PROPOSAL_REMINDER_LEAD_HOURS = 24;

export interface SourceEvent {
  eventId: string;
  eventType: string;
  timestamp: string;
  payload: unknown;
  correlationId?: string;
}

export type IngestResult =
  | { decision: 'created' | 'duplicate'; notificationId: string }
  | { decision: 'suppressed'; reason: SuppressionReason };

export interface PublishContext {
  /** When the fact happened. The push TTL counts from here. */
  timestamp: string;
  source: string;
  correlationId?: string;
  payload?: unknown;
}

const suppressed = (reason: SuppressionReason): IngestResult => ({ decision: 'suppressed', reason });

/** Turns owner events and due work into inbox items, at most one per recipient and business fact. */
export class IngestService {
  constructor(
    private readonly inbox: Pick<InboxRepository, 'create' | 'closeThread'> = getInboxRepository(),
    private readonly relay: Pick<RelayService, 'relayNow'> = new RelayService(),
    private readonly clock: () => Date = () => new Date(),
    private readonly directory: Pick<RecipientDirectory, 'resolve' | 'objection'> = getRecipientDirectory(),
    private readonly schedules: Pick<ScheduleRepository, 'saveIntent'> = getScheduleRepository(),
    private readonly preferences: Pick<UserPreferencesClient, 'get'> = new UserPreferencesClient(),
    private readonly whatsapp: Pick<WhatsAppDispatchService, 'dispatch'> = getWhatsAppDispatchService(),
  ) {}

  /**
   * One result per rule and recipient. Safe to repeat: when it throws part-way, a retry
   * finds the items already written and continues.
   */
  async ingest(event: SourceEvent): Promise<IngestResult[]> {
    const context: PublishContext = { timestamp: event.timestamp, source: event.eventType, correlationId: event.correlationId };
    const now = this.clock();
    if (now.getTime() - Date.parse(event.timestamp) > MAX_EVENT_AGE_HOURS * HOUR_MS) {
      logger.info({ event: 'notification_decision', eventId: event.eventId, ...context, ...suppressed(SUPPRESSION_REASON.REPLAY) });
      return [suppressed(SUPPRESSION_REASON.REPLAY)];
    }
    await this.close(event);

    const results: IngestResult[] = [];
    for (const rule of rulesForEvent(event.eventType)) {
      const plan = rule.plan?.(event.payload, now) ?? SUPPRESSION_REASON.NOT_APPLICABLE;
      results.push(...(await this.publish(rule, plan, { ...context, payload: event.payload })));
    }
    await this.planReminder(event, now);
    return results;
  }

  /** Decides, writes and logs one notification for everyone it is meant for. */
  async publish(rule: NotificationRule, plan: NotificationPlan | SuppressionReason, context: PublishContext): Promise<IngestResult[]> {
    const results = await this.decide(rule, plan, context);
    for (const result of results) {
      logger.info({
        event: 'notification_decision',
        ruleCode: rule.ruleCode,
        eventType: context.source,
        correlationId: context.correlationId,
        recipientKind: typeof plan === 'string' ? undefined : plan.recipient.kind,
        ...result,
      });
    }
    return results;
  }

  private async decide(rule: NotificationRule, plan: NotificationPlan | SuppressionReason, context: PublishContext): Promise<IngestResult[]> {
    if (!flags.isRuleEnabled(rule.ruleCode)) return [suppressed(SUPPRESSION_REASON.RULE_DISABLED)];
    if (typeof plan === 'string') return [suppressed(plan)];
    const templateCode = plan.templateCode ?? rule.templateCode;
    renderTemplate(findTemplate(templateCode, undefined), plan.variables);
    // Shadow mode comes after rendering, so it also proves the rule and template work.
    if (flags.shadowMode) return [suppressed(SUPPRESSION_REASON.SHADOW)];
    if (!flags.ingestEnabled) return [suppressed(SUPPRESSION_REASON.INGEST_DISABLED)];

    const objection = await this.directory.objection(plan);
    if (objection) return [suppressed(objection)];
    const scopes = await this.directory.resolve(plan.recipient);
    if (scopes.length === 0) return [suppressed(SUPPRESSION_REASON.NO_RECIPIENT)];
    const results: IngestResult[] = [];
    for (const scope of scopes) results.push(await this.create(rule, plan, templateCode, scope, context));
    return results;
  }

  private async create(
    rule: NotificationRule,
    plan: NotificationPlan,
    templateCode: string,
    scope: InboxScope,
    context: PublishContext,
  ): Promise<IngestResult> {
    const template = findTemplate(templateCode, await this.languageOf(scope.userId));
    // Counted from the event, so an old event never pushes.
    const ttlEnd = new Date(Date.parse(context.timestamp) + rule.pushTtlSeconds * 1000).toISOString();
    const planEnd = plan.pushExpiresAt && new Date(plan.pushExpiresAt).toISOString();
    const result = await this.inbox.create({
      notificationId: randomUUID(),
      scope,
      businessKey: businessKey(rule.ruleCode, scope, ...plan.facts),
      ruleCode: rule.ruleCode,
      category: rule.category,
      priority: rule.priority,
      ...renderTemplate(template, plan.variables),
      locale: template.locale,
      templateCode: template.templateCode,
      templateVersion: template.version,
      target: plan.target,
      actionRequired: plan.actionRequired ?? rule.actionRequired,
      respectsQuietHours: rule.respectsQuietHours,
      pushExpiresAt: planEnd && planEnd < ttlEnd ? planEnd : ttlEnd,
      push: !rule.inboxOnly,
      thread: plan.thread,
      correlationId: context.correlationId,
      now: this.clock().toISOString(),
    });
    if ('reason' in result) return suppressed(result.reason);
    await this.whatsapp.dispatch({
      rule,
      plan,
      scope,
      businessKey: businessKey(rule.ruleCode, scope, ...plan.facts),
      timestamp: context.timestamp,
      payload: context.payload,
      correlationId: context.correlationId,
      eventName: context.source,
    });
    if (!result.created) return { decision: 'duplicate', notificationId: result.notificationId };
    if (flags.schedulerEnabled && !rule.inboxOnly) await this.relay.relayNow(result.notificationId);
    return { decision: 'created', notificationId: result.notificationId };
  }

  /** Skips the lookup while every reader gets English. An unreadable preference also means English. */
  private async languageOf(userId: string): Promise<string | undefined> {
    if (!hasTranslations()) return undefined;
    try {
      return (await this.preferences.get(userId)).language;
    } catch {
      return undefined;
    }
  }

  /** Runs whichever rules are enabled: an item created earlier must still be ended. */
  private async close(event: SourceEvent): Promise<void> {
    if (flags.shadowMode || !flags.ingestEnabled) return;
    for (const closure of closuresForEvent(event.eventType, event.payload)) {
      const ended = await this.inbox.closeThread({ ...closure, now: this.clock().toISOString() });
      if (ended > 0) logger.info({ event: 'notification_thread_closed', eventType: event.eventType, correlationId: event.correlationId, ended });
    }
  }

  /** M02 is decided again when it is due; answering the proposal before then ends it. */
  private async planReminder(event: SourceEvent, now: Date): Promise<void> {
    if (event.eventType !== CAPACITY_PROPOSAL_SENT_EVENT_TYPE || !flags.isRuleEnabled(PROPOSAL_REMINDER_RULE_CODE)) return;
    if (flags.shadowMode || !flags.ingestEnabled) return;
    const payload = event.payload as CapacityProposalSentPayload;
    const dueAt = new Date(Date.parse(payload.responseDeadline) - PROPOSAL_REMINDER_LEAD_HOURS * HOUR_MS);
    // With less than a day to answer, the proposal notice itself is the reminder.
    if (dueAt <= now) return;
    await this.schedules.saveIntent({
      key: `${PROPOSAL_REMINDER_RULE_CODE}:${payload.proposalId}:${payload.aggregateVersion}`,
      ruleCode: PROPOSAL_REMINDER_RULE_CODE,
      payload,
      dueAt: dueAt.toISOString(),
      expiresAt: new Date(payload.responseDeadline).toISOString(),
      correlationId: event.correlationId,
      now: now.toISOString(),
    });
  }
}

let service: IngestService | undefined;

export function getIngestService(): IngestService {
  service ??= new IngestService();
  return service;
}
