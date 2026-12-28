import { EventSchemaError } from '@api-hub/middleware';
import { BaseError, LambdaRequest } from '@api-hub/utils';
import { ENTITLEMENT_POLICY, MAX_RECURRENCE_INTERVAL_WEEKS, RECURRENCE_FREQUENCY, SERVICE_WEEKDAYS } from '@api-hub/event-platform';
import { z } from 'zod';

import { assertCatalogName, assertVehicleType } from '../domain/catalog-validation';
import { BILLING_PERIOD, OFFERING_STATUS } from '../domain/offering-lifecycle';

const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be HH:mm');
const billingPeriod = z.enum([
  BILLING_PERIOD.ONE_TIME,
  BILLING_PERIOD.WEEKLY,
  BILLING_PERIOD.MONTHLY,
  BILLING_PERIOD.YEARLY,
]);
const packageStatus = z.enum([
  OFFERING_STATUS.DRAFT,
  OFFERING_STATUS.PUBLISHED,
  OFFERING_STATUS.PAUSED,
  OFFERING_STATUS.ARCHIVED,
]);

const vehiclePrice = z
  .object({
    vehicleType: id,
    /** Whole rupees: ₹649 is 649. Booking converts to paise only for the payment provider. */
    price: z.number().int().positive(),
    /** Total package duration for this vehicle, across visits in the billing period. */
    durationMinutes: z.number().int().positive().max(24 * 60 * 366),
  })
  .strict();

/** Largest group that may be required for one visit. */
export const MAX_REQUIRED_WORKERS = 10;

const weekday = z.enum(SERVICE_WEEKDAYS);

/** Omitted: `visitsPerPeriod` visits per billing cycle, as before this field existed. */
const serviceRecurrence = z
  .object({
    frequency: z.literal(RECURRENCE_FREQUENCY.WEEKLY),
    /** 1 = every week, 2 = alternate weeks. */
    interval: z.number().int().min(1).max(MAX_RECURRENCE_INTERVAL_WEEKS).default(1),
    visitsPerWeek: z.number().int().min(1).max(7),
    /** Omitted: the customer chooses `visitsPerWeek` days of the visit window. */
    daysOfWeek: z.array(weekday).min(1).max(7).optional(),
    entitlementPolicy: z.enum([ENTITLEMENT_POLICY.EVERY_OCCURRENCE, ENTITLEMENT_POLICY.FIXED_PER_BILLING_CYCLE]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.daysOfWeek) return;
    if (new Set(value.daysOfWeek).size !== value.daysOfWeek.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['daysOfWeek'], message: 'daysOfWeek must not repeat a day' });
    } else if (value.daysOfWeek.length !== value.visitsPerWeek) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['daysOfWeek'], message: 'daysOfWeek must list exactly visitsPerWeek days' });
    }
  });

const includedService = z
  .object({
    name: z.string().trim().min(1).max(100),
    serviceKey: id,
    categoryId: id,
    description: z.string().trim().max(500).optional(),
    /** Required for a fixed count. With an `everyOccurrence` rule the server derives it. */
    visitsPerPeriod: z.number().int().positive().optional(),
    /** Workers who must be present at the same time. Omitted = 1. */
    requiredWorkers: z.number().int().min(1).max(MAX_REQUIRED_WORKERS).optional(),
    /** Duration of one visit of this included service. */
    durationMinutes: z.number().int().positive().max(24 * 60),
    recurrence: serviceRecurrence.optional(),
  })
  .strict();

const visitWindow = z
  .object({
    visitWindowId: id,
    label: z.string().trim().min(1).max(100),
    allDay: z.boolean().optional(),
    startTime: time.optional(),
    endTime: time.optional(),
    preferredDays: z.array(weekday).min(1).max(7).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.allDay) {
      if (value.startTime || value.endTime) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'allDay window cannot include times' });
      }
      return;
    }
    if (!value.startTime || !value.endTime) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'window requires startTime and endTime, or allDay',
      });
    } else if (value.endTime <= value.startTime) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endTime'],
        message: 'endTime must be after startTime',
      });
    }
  });

/** Civil date in the business timezone (Asia/Kolkata). */
const civilDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD').refine(
  (value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  },
  'date must be a real calendar date',
);

/** Commercial availability. Neither field limits a subscription that is already sold. */
const lifecycleFields = {
  /** First day the package may be bought. null or omitted: from publication. */
  effectiveFrom: civilDate.nullable().optional(),
  /** Last day the package may be bought, inclusive. null or omitted: evergreen. */
  effectiveUntil: civilDate.nullable().optional(),
  /** false refuses auto-renewing plans. Omitted: supported, as before this field existed. */
  autoRenewSupported: z.boolean().optional(),
};

const packageFields = {
  ...lifecycleFields,
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(2000).optional(),
  categoryId: id,
  billingPeriod,
  currency: z.literal('INR'),
  displayOrder: z.number().int().min(0),
  status: packageStatus,
  includedServices: z.array(includedService).min(1).max(50),
  vehiclePricing: z.array(vehiclePrice).min(1).max(20),
  visitWindows: z.array(visitWindow).max(20).optional(),
};

function assertDateOrder(
  value: { effectiveFrom?: string | null; effectiveUntil?: string | null },
  ctx: z.RefinementCtx,
): void {
  if (value.effectiveFrom && value.effectiveUntil && value.effectiveUntil < value.effectiveFrom) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['effectiveUntil'], message: 'effectiveUntil must not be before effectiveFrom' });
  }
}

export const CreatePlatformPackageSchema = z
  .object({
    ...packageFields,
    currency: packageFields.currency.default('INR'),
    displayOrder: packageFields.displayOrder.default(0),
    status: z.literal(OFFERING_STATUS.DRAFT).default(OFFERING_STATUS.DRAFT),
  })
  .strict()
  .superRefine(assertDateOrder);

export const UpdatePlatformPackageSchema = z
  .object({
    name: packageFields.name.optional(),
    description: packageFields.description,
    categoryId: packageFields.categoryId.optional(),
    billingPeriod: packageFields.billingPeriod.optional(),
    currency: packageFields.currency.optional(),
    displayOrder: packageFields.displayOrder.optional(),
    status: packageFields.status.optional(),
    includedServices: packageFields.includedServices.optional(),
    vehiclePricing: packageFields.vehiclePricing.optional(),
    visitWindows: packageFields.visitWindows,
    ...lifecycleFields,
    expectedVersion: z.number().int().positive(),
  })
  .strict()
  .superRefine(assertDateOrder);

const optionalIsoDatetime = z
  .union([z.string().datetime(), z.null()])
  .optional()
  .transform((value) => (value == null ? undefined : value));

export const SalesControlSchema = z.object({
  enabled: z.boolean(),
  expectedVersion: z.number().int().positive().optional(),
  reason: z.string().trim().min(3).max(500),
  /** Portal clients send null to clear an optional window bound. */
  effectiveFrom: optionalIsoDatetime,
  effectiveUntil: optionalIsoDatetime,
  /** Vendors assigned by operations; never exposed as package ownership. Empty while awaiting supply. */
  fulfilmentVendorIds: z.array(id).max(25).default([]),
  /**
   * References to Vendor Service accepted capacity commitments that still hold supply.
   * Empty records the commercial decision only; the package is not sellable until one is linked.
   */
  capacityCommitmentIds: z.array(id).max(25).default([]),
}).strict().superRefine((value, ctx) => {
  if (value.effectiveFrom && value.effectiveUntil && value.effectiveUntil <= value.effectiveFrom) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['effectiveUntil'], message: 'effectiveUntil must be after effectiveFrom' });
  }
  if (value.capacityCommitmentIds.length > 0 && value.fulfilmentVendorIds.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['fulfilmentVendorIds'], message: 'fulfilmentVendorIds is required when capacityCommitmentIds are linked' });
  }
});

export type PlatformPackageInput = z.infer<typeof CreatePlatformPackageSchema>;
export type PlatformPackagePatch = z.infer<typeof UpdatePlatformPackageSchema>;
export type SalesControlInput = z.infer<typeof SalesControlSchema>;

export function validatePlatformPackage(request: LambdaRequest): PlatformPackageInput {
  return normalize(parse(CreatePlatformPackageSchema, request));
}

export function validatePlatformPackagePatch(request: LambdaRequest): PlatformPackagePatch {
  const value = parse(UpdatePlatformPackageSchema, request);
  if (Object.keys(value).length === 1) throw new BaseError('At least one package field is required', 400, 'VALIDATION_ERROR');
  const { expectedVersion, ...patch } = value;
  return { ...normalize(patch), expectedVersion };
}

export function validateSalesControl(request: LambdaRequest): SalesControlInput {
  return parse(SalesControlSchema, request);
}

function parse<T>(schema: z.ZodType<T>, request: LambdaRequest): T {
  const result = schema.safeParse(request.body);
  if (!result.success) throw new EventSchemaError('Request validation failed', result.error);
  return result.data;
}

function normalize<T extends {
  name?: string;
  vehiclePricing?: Array<{ vehicleType: string }>;
  includedServices?: Array<{ serviceKey: string }>;
}>(input: T): T {
  if (input.name !== undefined) input.name = assertCatalogName(input.name) as T['name'];
  if (input.vehiclePricing) {
    const types = new Set<string>();
    for (const price of input.vehiclePricing) {
      price.vehicleType = assertVehicleType(price.vehicleType);
      if (types.has(price.vehicleType)) throw new BaseError('vehicleType must be unique in vehiclePricing', 400, 'VALIDATION_ERROR');
      types.add(price.vehicleType);
    }
  }
  if (input.includedServices) {
    const keys = new Set<string>();
    for (const item of input.includedServices) {
      if (keys.has(item.serviceKey)) throw new BaseError('serviceKey must be unique within a package', 400, 'VALIDATION_ERROR');
      keys.add(item.serviceKey);
    }
  }
  return input;
}
