import { z } from 'zod';

/**
 * Availability ⇄ Booking fresh-initialization contract (IAM-invoked Lambda, no HTTP).
 *
 * Before a capacity activation scope may start in V2 without a legacy migration,
 * Availability asks Booking to count every customer obligation it holds for the
 * scope's communities and vendors. The answer is a read-only summary (counts and
 * a few sample ids); it is not an obligation export and carries no schedules,
 * durations or payment details.
 *
 * Only legacy obligations are counted: records pinned to the V2 engine
 * (`capacityEngine: 'v2'`) are owned by V2 capacity and excluded, so the same
 * check stays meaningful after the scope's first V2 sale.
 *
 * `complete: false` means Booking could not enumerate every candidate record
 * within its read budget. Callers must treat it as "not proven empty".
 */

export const CAPACITY_SCOPE_OBLIGATIONS_OPERATION = {
  SUMMARIZE: 'getCapacityScopeObligations',
} as const;

export const CAPACITY_SCOPE_OBLIGATIONS_LIMITS = {
  MAX_COMMUNITIES: 15,
  MAX_VENDORS: 15,
  SAMPLE_IDS: 10,
} as const;

export const CapacityScopeObligationsRequestSchema = z.object({
  communityIds: z.array(z.string().min(1)).min(1).max(CAPACITY_SCOPE_OBLIGATIONS_LIMITS.MAX_COMMUNITIES),
  vendorIds: z.array(z.string().min(1)).min(1).max(CAPACITY_SCOPE_OBLIGATIONS_LIMITS.MAX_VENDORS),
  correlationId: z.string().min(1).optional(),
});
export type CapacityScopeObligationsRequest = z.infer<typeof CapacityScopeObligationsRequestSchema>;

const Count = z.number().int().nonnegative();
const Samples = z.array(z.string()).max(CAPACITY_SCOPE_OBLIGATIONS_LIMITS.SAMPLE_IDS);

export const CapacityScopeObligationsSummarySchema = z.object({
  snapshotAt: z.string().min(1),
  complete: z.boolean(),
  /** Plans whose payment was captured and that are not cancelled, expired or completed. */
  paidPlans: Count,
  /** Plans still awaiting payment (an attempt may be in flight with the provider). */
  pendingPaymentPlans: Count,
  /** Payment records that are neither captured-and-settled nor finally failed. */
  openPaymentAttempts: Count,
  /** One-time bookings that are not cancelled, completed or released. */
  activeBookings: Count,
  /** Package visits that are not cancelled, completed or missed. */
  activeVisits: Count,
  samples: z.object({
    paidPlanIds: Samples,
    pendingPaymentPlanIds: Samples,
    paymentIds: Samples,
    bookingIds: Samples,
    visitIds: Samples,
  }),
});
export type CapacityScopeObligationsSummary = z.infer<typeof CapacityScopeObligationsSummarySchema>;

export const CapacityScopeObligationsResponseSchema = z.union([
  z.object({ data: CapacityScopeObligationsSummarySchema }),
  z.object({ error: z.object({ code: z.string(), message: z.string(), statusCode: z.number() }) }),
]);
export type CapacityScopeObligationsResponse = z.infer<typeof CapacityScopeObligationsResponseSchema>;
