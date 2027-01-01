import { z } from 'zod';
import { SERVICE_WEEKDAYS } from '@api-hub/event-platform';
import { LambdaRequest } from '@api-hub/utils';
import { EventSchemaError } from '@api-hub/middleware';

import { normalizeVisitDay } from '../domain/visit-recurrence';

const PARKING_BAY = /^[A-Za-z0-9][A-Za-z0-9 #/._-]{0,31}$/;

const serviceDay = z.string().transform((value, context) => {
  const day = normalizeVisitDay(value);
  if (!day) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'preferredServiceDay must be a weekday such as SAT or SATURDAY' });
    return z.NEVER;
  }
  return day;
});

/** Calendar order and no repeats, so equal choices are stored and compared equally. */
const serviceDays = z.array(serviceDay).min(1).max(7).transform((days) => SERVICE_WEEKDAYS.filter((day) => days.includes(day)));

const oneDayForm = (
  value: { preferredServiceDay?: string; preferredServiceDays?: string[] },
  context: z.RefinementCtx,
) => {
  if (value.preferredServiceDay && value.preferredServiceDays && value.preferredServiceDays.join() !== value.preferredServiceDay) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['preferredServiceDays'], message: 'send either preferredServiceDay or preferredServiceDays' });
  }
};

const civilDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD').refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, 'must be a real calendar date');

const scheduleChoice = {
  /** One day of the selected visit window. Omit to allow every day of the window. */
  preferredServiceDay: serviceDay.optional(),
  /** Several days of the window, for packages with more than one visit a week. */
  preferredServiceDays: serviceDays.optional(),
  /** Earliest visit day. Omit to start as soon as possible. */
  requestedStartDate: civilDate.optional(),
};

const communityLocation = z
  .object({
    fulfilmentType: z.literal('community'),
    communityId: z.string().trim().min(1),
    parkingBay: z.string().trim().regex(PARKING_BAY, 'parkingBay must be 1-32 letters, digits, spaces, or # / . _ -').optional(),
  })
  .strict();

/** Ask for a feasible dated schedule. Price, durations and vendor are always resolved server-side. */
export const CreatePlanQuoteSchema = z
  .object({
    offeringId: z.string().trim().min(1),
    vehicleId: z.string().trim().min(1),
    location: communityLocation,
    visitWindowId: z.string().trim().min(1),
    autoRenew: z.boolean(),
    ...scheduleChoice,
  })
  .strict()
  .superRefine(oneDayForm);

export type CreatePlanQuoteCommand = z.infer<typeof CreatePlanQuoteSchema>;

export const validateCreatePlanQuote = (req: LambdaRequest): CreatePlanQuoteCommand => {
  const result = CreatePlanQuoteSchema.safeParse(req.body);
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
};

/**
 * Create a package plan (not an ON_DEMAND booking).
 *
 * Identity comes from the authorizer. Vendor and final price are resolved from
 * the catalog offering + selected vehicle. `visitWindowId` is a package-defined
 * preference, not a dated availability slot. `autoRenew` is stored as selected.
 * Package plans are community-based and do not require a branch.
 *
 * `packageId` is accepted as an alias of `offeringId` for UI compatibility.
 */
export const CreateCustomerPlanSchema = z
  .object({
    /** Optional for Carish-owned packages; fulfilment partner is resolved server-side. */
    vendorId: z.string().trim().min(1).optional(),
    /** Optional concurrency pin for the Carish package contract. */
    packageVersion: z.number().int().positive().optional(),
    offeringId: z.string().trim().min(1).optional(),
    packageId: z.string().trim().min(1).optional(),
    vehicleId: z.string().trim().min(1),

    location: communityLocation,

    visitWindowId: z.string().trim().min(1),
    autoRenew: z.boolean(),
    ...scheduleChoice,
    /** Binds the plan to a schedule quote the customer accepted. */
    quoteId: z.string().trim().min(1).max(64).optional(),
    /** Buys the package a plan was asked to switch to. The start day is then set by the server. */
    replacesPlanId: z.string().trim().min(1).max(64).optional(),

    expectedPrice: z
      .object({
        totalMinor: z.number().int().nonnegative(),
        currency: z.string().regex(/^[A-Za-z]{3}$/),
      })
      .strict(),
  })
  .strict()
  .superRefine(oneDayForm)
  .superRefine((value, context) => {
    if (!value.offeringId && !value.packageId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['offeringId'],
        message: 'offeringId is required',
      });
    }

    if (
      value.offeringId &&
      value.packageId &&
      value.offeringId !== value.packageId
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['packageId'],
        message: 'packageId must match offeringId when both are provided',
      });
    }
  });

export type CreateCustomerPlanCommand = z.infer<typeof CreateCustomerPlanSchema> & {
  offeringId: string;
  packageId: string;
};

export const validateCreateCustomerPlan = (req: LambdaRequest): CreateCustomerPlanCommand => {
  const result = CreateCustomerPlanSchema.safeParse(req.body);
  if (!result.success) {
    throw new EventSchemaError('Request validation failed', result.error);
  }
  const offeringId = (result.data.offeringId ?? result.data.packageId)!.trim();
  return {
    ...result.data,
    offeringId,
    packageId: offeringId,
  };
};

/** One change per request: end the plan, move its later billing cycles to other days, or switch package (null undoes it). */
export const UpdateCustomerPlanSchema = z.union([
  z.object({ status: z.literal('CANCELLED'), reason: z.string().trim().min(1).max(500).optional() }).strict(),
  z.object({ preferredServiceDays: serviceDays }).strict(),
  z.object({
    switchTo: z.object({
      offeringId: z.string().trim().min(1),
      visitWindowId: z.string().trim().min(1),
      preferredServiceDays: serviceDays.optional(),
    }).strict().nullable(),
  }).strict(),
]);

export type UpdateCustomerPlanCommand = z.infer<typeof UpdateCustomerPlanSchema>;

export const validateUpdateCustomerPlan = (req: LambdaRequest): UpdateCustomerPlanCommand => {
  const result = UpdateCustomerPlanSchema.safeParse(req.body);
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
};
