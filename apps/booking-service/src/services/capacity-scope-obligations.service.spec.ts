import { CapacityScopeObligationsSummarySchema } from '@api-hub/event-platform';

import type { BookingsRepository, VendorWorkItem } from '../repositories/bookings.repository';
import type { CustomerPlansRepository } from '../repositories/customer-plans.repository';
import type { PaymentsRepository } from '../repositories/payments.repository';
import type { Booking } from '../types/api-types';
import { CapacityScopeObligationsService } from './capacity-scope-obligations.service';

interface PlanRow {
  planId: string;
  vendorId: string;
  communityId?: string;
  paymentStatus: string;
  capacityEngine?: string;
}

function fakes(input: {
  plans?: PlanRow[];
  planPayments?: Record<string, Array<{ paymentId: string; status: string; capacityEngine?: string }>>;
  communityBookings?: Record<string, Booking[]>;
  vendorWork?: Record<string, VendorWorkItem[]>;
  bookingPayments?: Record<string, Array<{ paymentId: string; status: string }>>;
  pageSize?: number;
}) {
  const plans = input.plans ?? [];
  const pageSize = input.pageSize ?? plans.length + 1;
  const plansRepo = {
    listAllPlansPage: jest.fn(async ({ exclusiveStartKey }: { exclusiveStartKey?: { offset: number } }) => {
      const offset = exclusiveStartKey?.offset ?? 0;
      const slice = plans.slice(offset, offset + pageSize);
      const next = offset + pageSize;
      return {
        items: slice.map((plan) => ({
          record: { ...plan, location: plan.communityId ? { communityId: plan.communityId } : undefined },
          resumeKey: {},
        })),
        ...(next < plans.length ? { lastEvaluatedKey: { offset: next } } : {}),
      };
    }),
    listPayments: jest.fn(async (planId: string) => input.planPayments?.[planId] ?? []),
  } as unknown as CustomerPlansRepository;
  const bookingsRepo = {
    getCommunityBookings: jest.fn(async (id: string) => input.communityBookings?.[id] ?? []),
    listVendorWorkItems: jest.fn(async (id: string) => input.vendorWork?.[id] ?? []),
  } as unknown as BookingsRepository;
  const paymentsRepo = {
    listBookingPayments: jest.fn(async (id: string) => input.bookingPayments?.[id] ?? []),
  } as unknown as PaymentsRepository;
  return new CapacityScopeObligationsService(plansRepo, bookingsRepo, paymentsRepo, () => new Date('2026-12-22T00:00:00Z'));
}

const request = { communityIds: ['c1'], vendorIds: ['v1'] };

describe('CapacityScopeObligationsService', () => {
  it('reports an empty, complete scope', async () => {
    const summary = await fakes({}).summarize(request);
    expect(CapacityScopeObligationsSummarySchema.parse(summary)).toEqual(summary);
    expect(summary).toMatchObject({
      complete: true,
      paidPlans: 0,
      pendingPaymentPlans: 0,
      openPaymentAttempts: 0,
      activeBookings: 0,
      activeVisits: 0,
    });
  });

  it('counts legacy plans, pending attempts, active bookings and visits; ignores V2, terminal and out-of-scope records', async () => {
    const summary = await fakes({
      plans: [
        { planId: 'p-paid', vendorId: 'v9', communityId: 'c1', paymentStatus: 'PAID' },
        { planId: 'p-v2', vendorId: 'v1', communityId: 'c1', paymentStatus: 'PAID', capacityEngine: 'v2' },
        { planId: 'p-other', vendorId: 'v9', communityId: 'c9', paymentStatus: 'PAID' },
        { planId: 'p-pending', vendorId: 'v1', paymentStatus: 'PENDING' },
        { planId: 'p-abandoned', vendorId: 'v1', paymentStatus: 'PENDING' },
      ],
      planPayments: {
        'p-pending': [{ paymentId: 'pay-1', status: 'PENDING' }],
        'p-abandoned': [{ paymentId: 'pay-2', status: 'FAILED' }],
      },
      communityBookings: {
        c1: [
          { id: 'b-active', bookingStatus: 'CONFIRMED', paymentStatus: 'PENDING' },
          { id: 'b-done', bookingStatus: 'COMPLETED' },
          { id: 'b-plan', planId: 'p-paid', bookingStatus: 'CONFIRMED' },
        ],
      },
      vendorWork: {
        v1: [
          { kind: 'booking', booking: { id: 'b-active', bookingStatus: 'CONFIRMED', paymentStatus: 'PENDING' } },
          { kind: 'visit', visit: { visitId: 'vis-legacy', status: 'SCHEDULED' } },
          { kind: 'visit', visit: { visitId: 'vis-v2', status: 'SCHEDULED', capacityEngine: 'v2' } },
          { kind: 'visit', visit: { visitId: 'vis-done', status: 'COMPLETED' } },
        ],
      },
      bookingPayments: { 'b-active': [{ paymentId: 'pay-b', status: 'PENDING' }] },
    }).summarize(request);

    expect(summary).toMatchObject({
      complete: true,
      paidPlans: 1,
      pendingPaymentPlans: 1,
      openPaymentAttempts: 1,
      activeBookings: 1,
      activeVisits: 1,
      samples: {
        paidPlanIds: ['p-paid'],
        pendingPaymentPlanIds: ['p-pending'],
        paymentIds: ['pay-1', 'pay-b'],
        bookingIds: ['b-active'],
        visitIds: ['vis-legacy'],
      },
    });
  });

  it('pages the plan list to the end', async () => {
    const plans = Array.from({ length: 7 }, (_, i) => ({ planId: `p${i}`, vendorId: 'v1', paymentStatus: 'PAID' }));
    const summary = await fakes({ plans, pageSize: 3 }).summarize(request);
    expect(summary.paidPlans).toBe(7);
    expect(summary.complete).toBe(true);
  });

  it('rejects malformed scopes', async () => {
    await expect(fakes({}).summarize({ communityIds: [], vendorIds: ['v1'] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(fakes({}).summarize({ communityIds: ['c1'] })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});
