import { z } from 'zod';
import { EventSchemaError } from '@api-hub/middleware';
import { LambdaRequest } from '@api-hub/utils';

import { MAX_BREAK_INTERVALS, MAX_DAILY_INTERVALS, MAX_OPERATIONAL_BUFFER_PERCENT, MAX_SUPPORTED_OFFERINGS } from '../domain/crew-capacity';
import { MAX_PROPOSAL_QUANTITY } from '../domain/capacity-commitment';

const id = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const communityId = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(
  (value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  },
  'Not a calendar date',
);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const reason = z.string().trim().min(1).max(500);
const dayOfWeek = z.enum(['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY']);
const days = z.array(dayOfWeek).min(1).max(7).refine((value) => new Set(value).size === value.length, 'Days must be unique');
const interval = z.object({ startTime: time, endTime: time }).strict().refine((value) => value.startTime < value.endTime, 'endTime must be after startTime');
const dayMinutes = z.number().int().min(30).max(24 * 60);
const weekMinutes = z.number().int().min(30).max(7 * 24 * 60);

export const UpdateWorkforceSettingsSchema = z
  .object({
    travelBufferMinutes: z.number().int().min(0).max(240),
    utilizationPercent: z.number().int().min(100 - MAX_OPERATIONAL_BUFFER_PERCENT).max(100),
    maxDailyMinutes: dayMinutes,
    maxWeeklyMinutes: weekMinutes,
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'Send at least one setting');

export const AddTeamMemberSchema = z
  .object({ staffId: id, effectiveFrom: date.optional(), effectiveTo: date.nullable().optional() })
  .strict();

/** Ends or reschedules the current or planned membership period. */
export const UpdateTeamMemberSchema = z
  .object({ effectiveFrom: date.optional(), effectiveTo: date.nullable().optional() })
  .strict()
  .refine((value) => value.effectiveFrom !== undefined || value.effectiveTo !== undefined, 'Send effectiveFrom or effectiveTo');

export const UpdateStaffWorkScheduleSchema = z
  .object({
    /** null removes the personal schedule: the person then works whenever the team works. */
    workSchedule: z
      .object({
        workingDays: days,
        workingIntervals: z.array(interval).min(1).max(MAX_DAILY_INTERVALS),
        breakIntervals: z.array(interval).max(MAX_BREAK_INTERVALS).default([]),
        maxDailyMinutes: dayMinutes.optional(),
        maxWeeklyMinutes: weekMinutes.optional(),
      })
      .strict()
      .nullable()
      .optional(),
    /** Offerings the person can deliver. null = every offering. */
    offeringIds: z.array(id).max(MAX_SUPPORTED_OFFERINGS * 5).nullable().optional(),
  })
  .strict()
  .refine((value) => value.workSchedule !== undefined || value.offeringIds !== undefined, 'Send workSchedule or offeringIds');

const coverageFields = {
  communityId,
  visitWindowId: id.optional(),
  daysOfWeek: days,
  startTime: time,
  endTime: time,
  timezone: z.string().trim().min(1).max(64).default('Asia/Kolkata'),
  effectiveFrom: date,
  effectiveTo: date.nullable().default(null),
};

export const CreateTeamCoverageSchema = z.object({ teamId: id, ...coverageFields }).strict();

export const ValidateTeamCoverageSchema = z
  .object({
    ...coverageFields,
    /** Omitted = evaluate every active team. */
    teamId: id.optional(),
    offeringIds: z.array(id).min(1).max(MAX_SUPPORTED_OFFERINGS).optional(),
    visitsPerDay: z.number().int().min(1).max(MAX_PROPOSAL_QUANTITY).optional(),
  })
  .strict();

export const UpdateTeamCoverageSchema = z
  .object({
    daysOfWeek: days.optional(),
    startTime: time.optional(),
    endTime: time.optional(),
    visitWindowId: id.nullable().optional(),
    effectiveFrom: date.optional(),
    effectiveTo: date.nullable().optional(),
    version: z.number().int().min(1),
    /** Required to take days or hours away from coverage that carries commitments. */
    confirmImpact: z.boolean().optional(),
    reason: reason.optional(),
  })
  .strict();

export const TeamCoverageActionSchema = z.object({ version: z.number().int().min(1), reason }).strict();

export type CreateTeamCoverageRequest = z.infer<typeof CreateTeamCoverageSchema>;
export type ValidateTeamCoverageRequest = z.infer<typeof ValidateTeamCoverageSchema>;

export function parseWorkforceBody<S extends z.ZodType>(schema: S, request: LambdaRequest): z.output<S> {
  const result = schema.safeParse(request.body ?? {});
  if (!result.success) {
    throw new EventSchemaError('Request validation failed', result.error);
  }
  return result.data;
}
