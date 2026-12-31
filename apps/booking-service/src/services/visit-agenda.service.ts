import { isV2Visit } from '../domain/v2-visit-rules';
import { BookingError } from '../errors';
import { CustomerPlansRepository, getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { VISIT_ENTITLEMENT_STATUS } from '../types/plan-checkout.types';

const PAGE_SIZE = 200;
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^\d{2}:\d{2}$/;

/** Ids and counts for reminders and daily summaries. No names, addresses, vehicles or prices. */
export interface AgendaVisit {
  visitId: string;
  planId: string;
  customerId: string;
  vendorId: string;
  communityId?: string;
  crewId?: string;
  requiredWorkers: number;
  windowId?: string;
  /** Local start of the purchased window. Absent when the plan has no clock window. */
  windowStart?: string;
  timezone?: string;
}

export interface VisitAgendaPage {
  visits: AgendaVisit[];
  nextCursor?: string;
}

type Plans = Pick<CustomerPlansRepository, 'queryOpsSchedule' | 'listVendorVisitsForDate' | 'getPlan'>;

/** Visits that will be delivered on one civil date: scheduled and paid for. For other services only. */
export class VisitAgendaService {
  constructor(private readonly plans: Plans = getCustomerPlansRepository()) {}

  /** A page can be empty and still have a cursor, because unpaid visits are left out after the read. */
  async list(input: { date?: unknown; vendorId?: unknown; cursor?: unknown }): Promise<VisitAgendaPage> {
    if (typeof input.date !== 'string' || !CIVIL_DATE.test(input.date)) {
      throw new BookingError('VALIDATION_ERROR', 'date must be a YYYY-MM-DD date', 400, 'date', false);
    }
    if (typeof input.vendorId === 'string' && input.vendorId) {
      return { visits: await this.deliverable(await this.plans.listVendorVisitsForDate(input.vendorId, input.date)) };
    }
    const page = await this.plans.queryOpsSchedule({
      date: input.date,
      limit: PAGE_SIZE,
      exclusiveStartKey: decodeCursor(input.cursor, input.date),
    });
    return {
      visits: await this.deliverable(page.items.map((item) => item.record)),
      ...(page.lastEvaluatedKey ? { nextCursor: encodeCursor(page.lastEvaluatedKey) } : {}),
    };
  }

  private async deliverable(records: PackageVisitRecord[]): Promise<AgendaVisit[]> {
    const scheduled = records.filter((visit) => visit.status === 'SCHEDULED');
    // V2 visits carry their own entitlement. Legacy visits are covered by their plan's payment.
    const legacyPlanIds = [...new Set(scheduled.filter((visit) => !isV2Visit(visit)).map((visit) => visit.planId))];
    const paidPlans = new Set<string>();
    for (let index = 0; index < legacyPlanIds.length; index += 25) {
      const plans = await Promise.all(legacyPlanIds.slice(index, index + 25).map((planId) => this.plans.getPlan(planId)));
      for (const plan of plans) if (plan?.paymentStatus === 'PAID' && plan.status !== 'CANCELLED') paidPlans.add(plan.planId);
    }
    return scheduled
      .filter((visit) =>
        isV2Visit(visit) ? visit.entitlementStatus === VISIT_ENTITLEMENT_STATUS.PAID : paidPlans.has(visit.planId),
      )
      .map(toAgendaVisit);
  }
}

function toAgendaVisit(visit: PackageVisitRecord): AgendaVisit {
  const window = visit.visitWindowSnapshot;
  const start = window?.allDay ? undefined : window?.startTime;
  return {
    visitId: visit.visitId,
    planId: visit.planId,
    customerId: visit.customerId,
    vendorId: visit.vendorId,
    ...(visit.communityId ? { communityId: visit.communityId } : {}),
    ...(visit.crewAssignment?.crewId ? { crewId: visit.crewAssignment.crewId } : {}),
    requiredWorkers: visit.requiredWorkers ?? 1,
    ...(visit.visitWindowId ? { windowId: visit.visitWindowId } : {}),
    ...(start && CLOCK.test(start) ? { windowStart: start } : {}),
    ...(window?.timezone ? { timezone: window.timezone } : {}),
  };
}

function encodeCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

function decodeCursor(cursor: unknown, date: string): Record<string, unknown> | undefined {
  if (cursor === undefined) return undefined;
  try {
    const key = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')) as Record<string, unknown>;
    if (key.GSI4PK === `OPS_SCHEDULE#${date}`) return key;
  } catch {
    // Reported below.
  }
  throw new BookingError('VALIDATION_ERROR', 'cursor is not valid for this date', 400, 'cursor', false);
}

let service: VisitAgendaService | undefined;

export function getVisitAgendaService(): VisitAgendaService {
  service ??= new VisitAgendaService();
  return service;
}
