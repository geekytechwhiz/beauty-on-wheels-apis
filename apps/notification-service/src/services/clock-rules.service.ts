import { CapacityProposalSentPayloadSchema } from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';
import { z } from 'zod';

import { env, flags } from '../configs/env.config';
import { DUE_SHARD_COUNT, ROUTE_KEY, SUPPRESSION_REASON } from '../domain/constants';
import { zonedInstant } from '../domain/civil-time';
import { safeTimeZone } from '../domain/quiet-hours';
import { clockRule, PROPOSAL_REMINDER_RULE_CODE, THREAD, type NotificationPlan } from '../domain/rules';
import { dailySchedules, dueRuns, WINDOW_REMINDER_LEAD_MINUTES, type DueRun } from '../domain/schedule';
import { StaffAvailabilityClient, VisitAgendaClient, type AgendaVisit, type StaffDay } from '../integrations/internal-lambda.client';
import { getScheduleRepository, type ScheduleRepository } from '../repositories/schedule.repository';
import type { IntentRecord } from '../types/records';
import { getIngestService, type IngestService, type PublishContext } from './ingest.service';

const logger = createLogger({ service: 'notification-clock-rules', redactPII: true });

const INTENT_PAGE = 50;
const CUSTOMER_CONCURRENCY = 10;
const WINDOW_LABELS: Readonly<Record<string, string>> = { morning: 'Morning', night: 'Night', weekend: 'Weekend' };

const WindowIntentSchema = z.object({
  vendorId: z.string().min(1),
  date: z.string().min(1),
  windowStart: z.string().min(1),
  timezone: z.string().optional(),
});
type WindowIntent = z.infer<typeof WindowIntentSchema>;

type PlanCopy = Pick<NotificationPlan, 'templateCode' | 'variables'>;

/** Reads each day once per tick, however many rules need it. */
class DayReader {
  private readonly days = new Map<string, Promise<AgendaVisit[]>>();
  private readonly staff = new Map<string, Promise<StaffDay[]>>();

  constructor(
    private readonly agenda: Pick<VisitAgendaClient, 'list'>,
    private readonly availability: Pick<StaffAvailabilityClient, 'list'>,
  ) {}

  visits(date: string): Promise<AgendaVisit[]> {
    return memo(this.days, date, () => this.agenda.list(date));
  }

  vendorStaff(vendorId: string, date: string): Promise<StaffDay[]> {
    return memo(this.staff, `${vendorId}#${date}`, () => this.availability.list(vendorId, date));
  }
}

/** Daily summaries, reminders and notifications planned for later. Run by the five-minute tick. */
export class ClockRulesService {
  constructor(
    private readonly schedules: ScheduleRepository = getScheduleRepository(),
    private readonly ingest: Pick<IngestService, 'publish'> = getIngestService(),
    private readonly agenda: Pick<VisitAgendaClient, 'list'> = new VisitAgendaClient(),
    private readonly availability: Pick<StaffAvailabilityClient, 'list'> = new StaffAvailabilityClient(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Finishes everything it can, then reports how much failed. Failed work is tried again on the next tick. */
  async tick(): Promise<{ created: number; failed: number }> {
    const reader = new DayReader(this.agenda, this.availability);
    const { schedules, rejected } = dailySchedules(env.NOTIFICATIONS_SCHEDULE);
    if (rejected.length > 0) logger.error({ event: 'notification_schedule_invalid', rejected });

    let created = 0;
    let failed = 0;
    for (const run of dueRuns(schedules, this.clock())) {
      if (!flags.isRuleEnabled(run.ruleCode)) continue;
      const result = await this.runDaily(run, reader);
      created += result.created;
      failed += result.failed;
    }
    const intents = await this.sendDueIntents(reader);
    created += intents.created;
    failed += intents.failed;
    logger.info({ event: 'clock_rules_completed', created, failed });
    return { created, failed };
  }

  /**
   * Developer run for one operational date. Production schedules stay unchanged.
   * Inbox business keys still suppress a second send of the same fact.
   */
  async tickForOperationalDate(operationalDate: string): Promise<{ created: number; failed: number }> {
    const reader = new DayReader(this.agenda, this.availability);
    const { schedules, rejected } = dailySchedules(env.NOTIFICATIONS_SCHEDULE);
    if (rejected.length > 0) logger.error({ event: 'notification_schedule_invalid', rejected });
    const scheduledAt = this.clock().toISOString();
    let created = 0;
    let failed = 0;
    for (const schedule of schedules) {
      if (!flags.isRuleEnabled(schedule.ruleCode)) continue;
      const result = await this.runDaily({ ruleCode: schedule.ruleCode, date: operationalDate, scheduledAt }, reader, true);
      created += result.created;
      failed += result.failed;
    }
    // Window reminders normally wait for the lead time. The DEV date hook sends them now.
    const windows = await this.fireWindowRemindersForDate(operationalDate, reader, scheduledAt);
    created += windows.created;
    failed += windows.failed;
    const intents = await this.sendDueIntents(reader);
    created += intents.created;
    failed += intents.failed;
    logger.info({ event: 'clock_rules_forced', operationalDate, created, failed });
    return { created, failed };
  }

  /** Sends S07 for every known window on the selected date without changing production due times. */
  private async fireWindowRemindersForDate(
    operationalDate: string,
    reader: DayReader,
    scheduledAt: string,
  ): Promise<{ created: number; failed: number }> {
    if (!flags.isRuleEnabled('S07')) return { created: 0, failed: 0 };
    const visits = await reader.visits(operationalDate);
    const windows = new Map<string, WindowIntent>();
    for (const { vendorId, windowStart, timezone } of visits) {
      if (windowStart) windows.set(`${vendorId}#${windowStart}#${timezone ?? ''}`, { vendorId, date: operationalDate, windowStart, timezone });
    }
    let created = 0;
    let failed = 0;
    for (const window of windows.values()) {
      try {
        const windowVisits = visits.filter(
          (visit) => visit.vendorId === window.vendorId && visit.windowStart === window.windowStart && visit.timezone === window.timezone,
        );
        if (windowVisits.length === 0) continue;
        const plans = windowReminders(window, windowVisits, await reader.vendorStaff(window.vendorId, operationalDate), scheduledAt);
        const result = await this.publishAll({ ruleCode: 'S07', scheduledAt, date: operationalDate }, plans);
        created += result.created;
        failed += result.failed;
      } catch (error) {
        failed += 1;
        logger.warn({ event: 'clock_rule_vendor_failed', ruleCode: 'S07', date: operationalDate, vendorId: window.vendorId, error: nameOf(error) });
      }
    }
    return { created, failed };
  }

  private async runDaily(due: DueRun, reader: DayReader, force = false): Promise<{ created: number; failed: number }> {
    const run = await this.schedules.claimRun(due.ruleCode, due.date, this.clock().toISOString());
    if (!run && !force) return { created: 0, failed: 0 };
    let result: { created: number; failed: number };
    try {
      const visits = await reader.visits(due.date);
      if (due.ruleCode === 'S07') result = await this.planWindowReminders(due, visits);
      else if (due.ruleCode === 'C03') result = await this.publishAll(due, customerReminders(due, visits));
      else result = await this.runPerVendor(due, visits, reader);
    } catch (error) {
      logger.warn({ event: 'clock_rule_failed', ...due, error: nameOf(error) });
      result = { created: 0, failed: 1 };
    }
    const now = this.clock().toISOString();
    // One vendor's failure keeps the run open. What was already written is not written again.
    if (run) {
      if (result.failed > 0) await this.schedules.abandonRun(run);
      else await this.schedules.completeRun(run, result.created, now);
    }
    logger.info({ event: 'clock_rule_run', ...due, attempt: run?.attemptCount, forced: force, ...result });
    return result;
  }

  private async runPerVendor(due: DueRun, visits: AgendaVisit[], reader: DayReader) {
    let created = 0;
    let failed = 0;
    for (const [vendorId, vendorVisits] of groupBy(visits, (visit) => visit.vendorId)) {
      try {
        const plans = await vendorPlans(due, vendorId, vendorVisits, () => reader.vendorStaff(vendorId, due.date));
        const result = await this.publishAll(due, plans);
        created += result.created;
        failed += result.failed;
      } catch (error) {
        logger.warn({ event: 'clock_rule_vendor_failed', ...due, vendorId, error: nameOf(error) });
        failed += 1;
      }
    }
    return { created, failed };
  }

  private async publishAll(due: { ruleCode: string; scheduledAt: string; date?: string }, plans: NotificationPlan[]) {
    const context: PublishContext = { timestamp: due.scheduledAt, source: 'schedule', payload: due.date ? { date: due.date } : undefined };
    let created = 0;
    let failed = 0;
    for (let index = 0; index < plans.length; index += CUSTOMER_CONCURRENCY) {
      const batch = plans.slice(index, index + CUSTOMER_CONCURRENCY);
      const settled = await Promise.allSettled(batch.map((plan) => this.ingest.publish(clockRule(due.ruleCode), plan, context)));
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') created += outcome.value.filter((item) => item.decision === 'created').length;
        else {
          failed += 1;
          logger.warn({ event: 'clock_rule_publish_failed', ruleCode: due.ruleCode, error: nameOf(outcome.reason) });
        }
      }
    }
    return { created, failed };
  }

  /** One planned reminder per vendor and known window start. Who works then is read when it is due. */
  private async planWindowReminders(due: DueRun, visits: AgendaVisit[]) {
    const now = this.clock();
    const windows = new Map<string, WindowIntent>();
    for (const { vendorId, windowStart, timezone } of visits) {
      if (windowStart) windows.set(`${vendorId}#${windowStart}#${timezone ?? ''}`, { vendorId, date: due.date, windowStart, timezone });
    }
    for (const [key, window] of windows) {
      const start = zonedInstant(window.date, window.windowStart, safeTimeZone(window.timezone));
      if (start <= now) continue;
      await this.schedules.saveIntent({
        key: `S07:${due.date}:${key}`,
        ruleCode: 'S07',
        payload: window,
        dueAt: new Date(start.getTime() - WINDOW_REMINDER_LEAD_MINUTES * 60_000).toISOString(),
        expiresAt: start.toISOString(),
        now: now.toISOString(),
      });
    }
    return { created: 0, failed: 0 };
  }

  private async sendDueIntents(reader: DayReader) {
    let created = 0;
    let failed = 0;
    for (let shard = 0; shard < DUE_SHARD_COUNT; shard += 1) {
      for (const intent of await this.schedules.dueIntents(shard, this.clock().toISOString(), INTENT_PAGE)) {
        try {
          const result = await this.sendIntent(intent, reader);
          created += result.created;
          if (result.failed > 0) failed += result.failed;
          else await this.schedules.completeIntent(intent, result.outcome, this.clock().toISOString());
        } catch (error) {
          failed += 1;
          logger.warn({ event: 'notification_intent_failed', intentId: intent.intentId, ruleCode: intent.ruleCode, error: nameOf(error) });
        }
      }
    }
    return { created, failed };
  }

  private async sendIntent(intent: IntentRecord, reader: DayReader): Promise<{ created: number; failed: number; outcome: string }> {
    const now = this.clock();
    if (intent.expiresAt <= now.toISOString()) return { created: 0, failed: 0, outcome: SUPPRESSION_REASON.EXPIRED };
    if (!flags.isRuleEnabled(intent.ruleCode)) return { created: 0, failed: 0, outcome: SUPPRESSION_REASON.RULE_DISABLED };
    let plans: NotificationPlan[] = [];
    if (intent.ruleCode === PROPOSAL_REMINDER_RULE_CODE) {
      const plan = clockRule(intent.ruleCode).plan?.(CapacityProposalSentPayloadSchema.parse(intent.payload) as never, now);
      if (plan && typeof plan !== 'string') plans = [plan];
    } else {
      const window = WindowIntentSchema.parse(intent.payload);
      const visits = (await reader.visits(window.date)).filter(
        (visit) => visit.vendorId === window.vendorId && visit.windowStart === window.windowStart && visit.timezone === window.timezone,
      );
      if (visits.length > 0) {
        plans = windowReminders(window, visits, await reader.vendorStaff(window.vendorId, window.date), intent.expiresAt);
      }
    }
    const result = await this.publishAll({ ruleCode: intent.ruleCode, scheduledAt: intent.dueAt }, plans);
    return { ...result, outcome: result.created > 0 ? 'created' : SUPPRESSION_REASON.NOT_APPLICABLE };
  }
}

/** One reminder per customer and day, for all of their cars. */
function customerReminders(due: DueRun, visits: AgendaVisit[]): NotificationPlan[] {
  return [...groupBy(visits, (visit) => visit.customerId)].map(([customerId, washes]) => {
    const window = WINDOW_LABELS[washes[0].windowId ?? ''];
    const copy: PlanCopy =
      washes.length > 1
        ? { templateCode: 'washesTomorrow', variables: { count: washes.length } }
        : window
          ? { templateCode: 'washTomorrowWindow', variables: { window } }
          : {};
    return {
      recipient: { kind: 'customer', userId: customerId },
      facts: [due.date],
      thread: {
        key: THREAD.washDay(customerId, due.date),
        order: Date.parse(due.scheduledAt),
        subjects: washes.map((visit) => visit.visitId),
      },
      target: { routeKey: ROUTE_KEY.CUSTOMER_UPCOMING_WASHES },
      ...copy,
    };
  });
}

async function vendorPlans(
  due: DueRun,
  vendorId: string,
  visits: AgendaVisit[],
  readStaff: () => Promise<StaffDay[]>,
): Promise<NotificationPlan[]> {
  const { date } = due;
  const managers = { kind: 'managers' as const, vendorId };
  const unassigned = visits.filter((visit) => !visit.crewId).length;
  const byCrew = groupBy(visits.filter((visit) => visit.crewId), (visit) => visit.crewId ?? '');
  const inWindow = (windowId: string) => visits.filter((visit) => visit.windowId === windowId).length;
  const windows = { morning: inWindow('morning'), night: inWindow('night'), weekend: inWindow('weekend') };
  // Vendors name their own windows. A split that leaves washes out would read as "Washes: 1 (Morning 0, ...)".
  const splits = windows.morning + windows.night + windows.weekend === visits.length;
  const summary = {
    washes: visits.length,
    ...(splits ? windows : {}),
    communities: new Set(visits.map((visit) => visit.communityId).filter(Boolean)).size,
    crews: byCrew.size,
    unassigned,
  };

  switch (due.ruleCode) {
    case 'M04': {
      const unconfirmed = staffWithWork(await readStaff(), byCrew).filter(({ member }) => member.status === 'notConfirmed').length;
      return [{
        recipient: managers,
        facts: [date],
        target: { routeKey: ROUTE_KEY.MANAGER_PLANNING, resourceId: date },
        ...(splits ? {} : { templateCode: 'operationsTomorrowTotal' }),
        variables: { ...summary, unconfirmed },
      }];
    }
    case 'M05':
      return [{
        recipient: managers,
        facts: [date],
        target: { routeKey: ROUTE_KEY.MANAGER_TODAY, resourceId: date },
        ...(splits ? {} : { templateCode: 'operationsTodayTotal' }),
        variables: summary,
      }];
    case 'M07': {
      const staff = await readStaff();
      return [...byCrew].flatMap(([crewId, crewVisits]) => {
        const needed = Math.max(...crewVisits.map((visit) => visit.requiredWorkers));
        const present = staff.filter((member) => member.crewIds.includes(crewId) && member.status !== 'unavailable').length;
        return present >= needed
          ? []
          : [{
              recipient: managers,
              facts: [crewId, date],
              target: { routeKey: ROUTE_KEY.MANAGER_CREW, resourceId: crewId, secondaryId: date },
              variables: { date: { date } },
            }];
      });
    }
    case 'M09':
      return unassigned === 0
        ? []
        : [{
            recipient: managers,
            facts: [date],
            target: { routeKey: ROUTE_KEY.MANAGER_EXCEPTIONS, resourceId: date },
            variables: { count: unassigned, date: { date } },
          }];
    case 'S01':
    case 'S02':
      return staffWithWork(await readStaff(), byCrew)
        .filter(({ member }) => member.status === 'notConfirmed')
        .map(({ member }) => ({
          recipient: { kind: 'staff', vendorId, staffId: member.staffId },
          facts: [date],
          thread: { key: THREAD.availabilityRequest(member.staffId, date), order: Date.parse(due.scheduledAt) },
          target: { routeKey: ROUTE_KEY.CREW_AVAILABILITY, resourceId: date },
        }));
    case 'S03':
    case 'S04':
      return staffWithWork(await readStaff(), byCrew)
        .filter(({ member }) => member.status !== 'unavailable')
        .map(({ member, count }) => ({
          recipient: { kind: 'staff', vendorId, staffId: member.staffId },
          facts: [date],
          target: { routeKey: due.ruleCode === 'S03' ? ROUTE_KEY.CREW_SCHEDULE : ROUTE_KEY.CREW_TODAY, resourceId: date },
          variables: { count },
        }));
    default:
      throw new Error(`No daily plan for ${due.ruleCode}`);
  }
}

function windowReminders(window: WindowIntent, visits: AgendaVisit[], staff: StaffDay[], startsAt: string): NotificationPlan[] {
  const byCrew = groupBy(visits.filter((visit) => visit.crewId), (visit) => visit.crewId ?? '');
  const label = WINDOW_LABELS[visits[0].windowId ?? ''];
  const copyOf = (count: number): PlanCopy =>
    label ? { variables: { window: label, count } } : { templateCode: 'workStarting', variables: { count } };
  return staffWithWork(staff, byCrew)
    .filter(({ member }) => member.status !== 'unavailable')
    .map(({ member, count }) => ({
      recipient: { kind: 'staff', vendorId: window.vendorId, staffId: member.staffId },
      facts: [window.date, window.windowStart],
      target: { routeKey: ROUTE_KEY.CREW_TODAY, resourceId: window.date },
      pushExpiresAt: startsAt,
      ...copyOf(count),
    }));
}

/** Each person once, with the washes of all their crews. */
function staffWithWork(staff: StaffDay[], byCrew: Map<string, AgendaVisit[]>) {
  return staff
    .map((member) => ({ member, count: member.crewIds.reduce((sum, crewId) => sum + (byCrew.get(crewId)?.length ?? 0), 0) }))
    .filter(({ count }) => count > 0);
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

function memo<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached;
  const loading = load();
  cache.set(key, loading);
  return loading;
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}
