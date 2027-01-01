import { z } from 'zod';

import {
  BILLING_PERIOD,
  DEFAULT_OFFERING_CURRENCY,
  OFFERING_STATUS,
  SUPPORTED_OFFERING_TYPES,
} from '../domain/offering-lifecycle';

const timeSchema = z.string().regex(/^\d{2}:\d{2}$/, 'time must be HH:mm');

const OFFERING_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const offeringIdSchema = (field: string) =>
  z.string().min(1, `${field} is required`).regex(OFFERING_ID_PATTERN, `${field} is invalid`);

const validityDaysSchema = z.number().int().min(1).max(730);

const VehiclePriceSchema = z.object({
  vehicleType: z.string().min(1),
  /** Integer minor units (paise for INR). Final customer price for this vehicle. */
  price: z.number().int().min(0),
  /**
   * Total package duration across visits in the billing period for this vehicle
   * (not a single-visit duration). Per-visit duration is on includedServices.
   */
  durationMinutes: z.number().int().positive(),
}).strict();

const IncludedServiceSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  categoryId: z.string().min(1),
  tags: z.array(z.string().min(1).max(50)).max(20).optional(),
  serviceKey: offeringIdSchema('serviceKey').optional(),
  visitsPerPeriod: z.number().int().positive(),
  /** Duration of one visit of this included service. */
  durationMinutes: z.number().int().positive(),
}).strict();

const preferredDaySchema = z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);

const VisitWindowSchema = z.object({
  visitWindowId: z.string().min(1).max(64),
  label: z.string().min(1).max(100),
  allDay: z.boolean().optional(),
  startTime: timeSchema.optional(),
  endTime: timeSchema.optional(),
  /** Service weekdays used when Booking materializes dated package visits. */
  preferredDays: z.array(preferredDaySchema).min(1).max(7).optional(),
  /** IANA timezone for civil service dates (e.g. Asia/Kolkata). */
  timezone: z.string().trim().min(1).max(64).optional(),
}).strict().superRefine((value, context) => {
  if (value.allDay === true) {
    if (value.startTime !== undefined || value.endTime !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'all-day visit windows must not include startTime or endTime',
      });
    }
    return;
  }
  if (!value.startTime || !value.endTime) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'visit windows require startTime and endTime, or allDay: true',
    });
    return;
  }
  const start = minutesOf(value.startTime);
  const end = minutesOf(value.endTime);
  if (start === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['startTime'],
      message: 'startTime must be a valid HH:mm time',
    });
  }
  if (end === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['endTime'],
      message: 'endTime must be a valid HH:mm time',
    });
  }
  if (start !== undefined && end !== undefined && end <= start) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['endTime'],
      message: 'endTime must be after startTime',
    });
  }
});

export const CreateOfferingSchema = z.object({
  vendorId: offeringIdSchema('vendorId'),
  categoryId: offeringIdSchema('categoryId'),
  offeringType: z.enum(SUPPORTED_OFFERING_TYPES),
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  billingPeriod: z.enum([
    BILLING_PERIOD.ONE_TIME,
    BILLING_PERIOD.WEEKLY,
    BILLING_PERIOD.MONTHLY,
    BILLING_PERIOD.YEARLY,
  ]),
  currency: z.string().length(3).optional().default(DEFAULT_OFFERING_CURRENCY),
  validityDays: validityDaysSchema.optional(),
  vehiclePricing: z.array(VehiclePriceSchema).min(1),
  includedServices: z.array(IncludedServiceSchema).min(1),
  visitWindows: z.array(VisitWindowSchema).min(1).max(20).optional(),
  status: z.enum([
    OFFERING_STATUS.DRAFT,
    OFFERING_STATUS.PUBLISHED,
  ]).optional().default(OFFERING_STATUS.DRAFT),
  displayOrder: z.number().int().min(0).optional().default(0),
  communityIds: z.array(z.string().min(1)).max(25).optional(),
}).strict();

export const PatchOfferingSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(500).optional(),
  billingPeriod: z.enum([
    BILLING_PERIOD.ONE_TIME,
    BILLING_PERIOD.WEEKLY,
    BILLING_PERIOD.MONTHLY,
    BILLING_PERIOD.YEARLY,
  ]).optional(),
  currency: z.string().length(3).optional(),
  validityDays: validityDaysSchema.optional(),
  vehiclePricing: z.array(VehiclePriceSchema).min(1).optional(),
  includedServices: z.array(IncludedServiceSchema).min(1).optional(),
  visitWindows: z.array(VisitWindowSchema).min(1).max(20).optional(),
  status: z.enum([
    OFFERING_STATUS.DRAFT,
    OFFERING_STATUS.PUBLISHED,
    OFFERING_STATUS.PAUSED,
    OFFERING_STATUS.ARCHIVED,
  ]).optional(),
  displayOrder: z.number().int().min(0).optional(),
  /** Optimistic concurrency. When set, must match the stored version. */
  expectedVersion: z.number().int().positive().optional(),
}).strict();

export type CreateOfferingInput = z.infer<typeof CreateOfferingSchema>;
export type PatchOfferingInput = z.infer<typeof PatchOfferingSchema>;

export interface ValidatedIncludedService {
  name: string;
  description?: string;
  categoryId: string;
  tags?: string[];
  serviceKey?: string;
  visitsPerPeriod: number;
  durationMinutes: number;
}

function minutesOf(value: string): number | undefined {
  const [hour, minute] = value.split(':').map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour > 23 || minute > 59) {
    return undefined;
  }
  return hour * 60 + minute;
}
