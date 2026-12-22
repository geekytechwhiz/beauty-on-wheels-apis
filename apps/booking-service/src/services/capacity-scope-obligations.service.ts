import {
  CAPACITY_SCOPE_OBLIGATIONS_LIMITS,
  CapacityScopeObligationsRequestSchema,
  type CapacityScopeObligationsSummary,
} from '@api-hub/event-platform';
import { createLogger } from '@api-hub/observability';

import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import { BookingError } from '../errors';
import { BookingsRepository, getBookingsRepository } from '../repositories/bookings.repository';
import { CustomerPlansRepository, getCustomerPlansRepository } from '../repositories/customer-plans.repository';
import { PaymentsRepository, getPaymentsRepository } from '../repositories/payments.repository';
import { PACKAGE_VISIT_STATUS } from '../types/package-visit.types';

const logger = createLogger({ service: 'booking-capacity-scope-obligations', redactPII: true });

/** Upper bound on the global plan list read; beyond it the summary reports `complete: false`. */
const MAX_PLANS_SCANNED = 20_000;
const PLAN_PAGE_SIZE = 500;
const TERMINAL_BOOKING_STATUSES: ReadonlySet<string> = new Set(['COMPLETED', 'CANCELLED']);
const TERMINAL_VISIT_STATUSES: ReadonlySet<string> = new Set([
  PACKAGE_VISIT_STATUS.COMPLETED,
  PACKAGE_VISIT_STATUS.CANCELLED,
  PACKAGE_VISIT_STATUS.MISSED,
]);

class Samples {
  private readonly ids: string[] = [];
  add(id: string | undefined): void {
    if (id && this.ids.length < CAPACITY_SCOPE_OBLIGATIONS_LIMITS.SAMPLE_IDS) this.ids.push(id);
  }
  list(): string[] {
    return [...this.ids];
  }
}

/**
 * Read-only count of legacy customer obligations for a capacity activation
 * scope, so Availability can prove a fresh-init scope is empty. Records pinned
 * to the V2 engine are excluded: V2 capacity already owns them. Uses existing
 * access patterns only (global plan list, vendor and community GSI1).
 */
export class CapacityScopeObligationsService {
  constructor(
    private readonly plans: CustomerPlansRepository = getCustomerPlansRepository(),
    private readonly bookings: BookingsRepository = getBookingsRepository(),
    private readonly payments: PaymentsRepository = getPaymentsRepository(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async summarize(input: unknown): Promise<CapacityScopeObligationsSummary> {
    const parsed = CapacityScopeObligationsRequestSchema.safeParse(input);
    if (!parsed.success) {
      throw new BookingError('VALIDATION_ERROR', 'communityIds and vendorIds must each list 1..15 ids', 400, undefined, false);
    }
    const communities = new Set(parsed.data.communityIds);
    const vendors = new Set(parsed.data.vendorIds);
    const snapshotAt = this.now().toISOString();
    let complete = true;

    let paidPlans = 0;
    let pendingPaymentPlans = 0;
    let openPaymentAttempts = 0;
    const paidPlanIds = new Samples();
    const pendingPlanIds = new Samples();
    const paymentIds = new Samples();

    let scanned = 0;
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.plans.listAllPlansPage({ limit: PLAN_PAGE_SIZE, ...(cursor ? { exclusiveStartKey: cursor } : {}) });
      scanned += page.items.length;
      for (const { record: plan } of page.items) {
        if (plan.capacityEngine === CAPACITY_ENGINE.V2) continue;
        if (!communities.has(plan.location?.communityId ?? '') && !vendors.has(plan.vendorId)) continue;
        if (plan.paymentStatus === 'PAID') {
          paidPlans += 1;
          paidPlanIds.add(plan.planId);
          continue;
        }
        const pending = (await this.plans.listPayments(plan.planId)).filter(
          (payment) => payment.status === 'PENDING' && payment.capacityEngine !== CAPACITY_ENGINE.V2,
        );
        if (pending.length > 0) {
          pendingPaymentPlans += 1;
          pendingPlanIds.add(plan.planId);
          pending.forEach((payment) => paymentIds.add(payment.paymentId));
        }
      }
      cursor = page.lastEvaluatedKey;
      if (cursor && scanned >= MAX_PLANS_SCANNED) {
        complete = false;
        break;
      }
    } while (cursor);

    let activeBookings = 0;
    let activeVisits = 0;
    const bookingIds = new Samples();
    const visitIds = new Samples();
    const seenBookings = new Set<string>();
    const countBooking = async (booking: { id?: string; planId?: string; bookingStatus?: string; paymentStatus?: string }) => {
      if (!booking.id || booking.planId?.trim() || seenBookings.has(booking.id)) return;
      seenBookings.add(booking.id);
      if (TERMINAL_BOOKING_STATUSES.has(booking.bookingStatus ?? '')) return;
      activeBookings += 1;
      bookingIds.add(booking.id);
      if (booking.paymentStatus !== 'PENDING') return;
      for (const payment of await this.payments.listBookingPayments(booking.id)) {
        if (payment.status !== 'PENDING') continue;
        openPaymentAttempts += 1;
        paymentIds.add(payment.paymentId);
      }
    };

    for (const communityId of communities) {
      for (const booking of await this.bookings.getCommunityBookings(communityId)) await countBooking(booking);
    }
    for (const vendorId of vendors) {
      for (const item of await this.bookings.listVendorWorkItems(vendorId)) {
        if (item.kind === 'booking') {
          await countBooking(item.booking);
          continue;
        }
        const visit = item.visit;
        if (visit.capacityEngine === CAPACITY_ENGINE.V2 || TERMINAL_VISIT_STATUSES.has(visit.status ?? '')) continue;
        activeVisits += 1;
        visitIds.add(visit.visitId);
      }
    }

    const summary: CapacityScopeObligationsSummary = {
      snapshotAt,
      complete,
      paidPlans,
      pendingPaymentPlans,
      openPaymentAttempts,
      activeBookings,
      activeVisits,
      samples: {
        paidPlanIds: paidPlanIds.list(),
        pendingPaymentPlanIds: pendingPlanIds.list(),
        paymentIds: paymentIds.list(),
        bookingIds: bookingIds.list(),
        visitIds: visitIds.list(),
      },
    };
    logger.info({
      event: 'capacity_scope_obligations_summarized',
      communities: communities.size,
      vendors: vendors.size,
      plansScanned: scanned,
      complete,
      paidPlans,
      pendingPaymentPlans,
      openPaymentAttempts,
      activeBookings,
      activeVisits,
    });
    return summary;
  }
}

let service: CapacityScopeObligationsService | undefined;
export function getCapacityScopeObligationsService(): CapacityScopeObligationsService {
  service ??= new CapacityScopeObligationsService();
  return service;
}
