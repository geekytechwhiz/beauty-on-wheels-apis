import type { ServiceRecurrence } from '@api-hub/event-platform';

import type { VisitDay } from './customer-plan.types';

/** How a V2 plan's visit records come into being. Capacity is reserved the same way under both. */
export const VISIT_GENERATION_STRATEGY = {
  /** Every reserved visit is written at purchase and at each extension. */
  LEGACY_PREGENERATED: 'legacyPregenerated',
  /** Only visits inside the rolling horizon are written; the rest stay reserved capacity. */
  ROLLING_GENERATION_V2: 'rollingGenerationV2',
} as const;
export type VisitGenerationStrategy = (typeof VISIT_GENERATION_STRATEGY)[keyof typeof VISIT_GENERATION_STRATEGY];

export interface PlanScheduleService {
  serviceId: string;
  name: string;
  durationMinutes: number;
  requiredWorkers?: number;
  visitsPerPeriod: number;
  recurrence?: ServiceRecurrence;
}

/** The package rules a customer agreed to. Later package edits never reach it. */
export interface PlanScheduleTerms {
  preferredDays: VisitDay[];
  visitWindowId: string;
  packageVersion?: number;
  services: PlanScheduleService[];
}

/**
 * The recurring schedule of a plan and its generation cursor.
 * PK CUSTOMER_PLAN#{planId}  SK SCHEDULE#CURRENT
 * GSI2 VISIT_GENERATION_DUE#{shard} / {nextGenerationAt}#{planId}#{scheduleId}, sparse: absent once the plan has ended.
 */
export interface PlanScheduleRecord extends PlanScheduleTerms {
  scheduleId: string;
  planId: string;
  vendorId: string;
  timezone: string;
  /** Schedule version; rises with every change of days. */
  version: number;
  effectiveFromDate: string;
  /** Last day, inclusive, whose visits exist. Moves only after all of them are stored. */
  generatedThroughDate: string;
  nextGenerationAt?: string;
  lastGeneratedAt?: string;
  /** Held by the one worker allowed to write visits. Removed by any change to the plan, which stops that worker. */
  leaseToken?: string;
  leaseExpiresAt?: string;
  failures?: number;
  lastErrorCode?: string;
  createdAt: string;
  updatedAt: string;
}

/** Immutable history. PK CUSTOMER_PLAN#{planId}  SK SCHEDULE_REV#{version:04d}. */
export interface PlanScheduleRevisionRecord extends PlanScheduleTerms {
  scheduleId: string;
  planId: string;
  version: number;
  effectiveFromDate: string;
  reason: 'purchase' | 'daysChanged' | 'migration';
  createdAt: string;
}

export const VISIT_GENERATION_MESSAGE_VERSION = 1;

/** SQS body. Carries no customer data. */
export interface VisitGenerationMessage {
  schemaVersion: typeof VISIT_GENERATION_MESSAGE_VERSION;
  planId: string;
  dueAt: string;
  correlationId: string;
}

export const PLAN_EXCEPTION_KIND = {
  /** Later cycles could not be reserved. Existing reservations are kept and the extension is tried again daily. */
  COVERAGE_MISSING: 'coverageMissing',
  /** Visits could not be created several times in a row. */
  GENERATION_FAILED: 'generationFailed',
  /** Stored visits disagree with the reservation in a way no worker may repair by itself. */
  VISIT_MISMATCH: 'visitMismatch',
  /** Some later cycles stayed on the old days. */
  SCHEDULE_CHANGE_INCOMPLETE: 'scheduleChangeIncomplete',
  /** A cancelled plan had paid visits left; someone decides about a refund. */
  CANCELLATION_REVIEW: 'cancellationReview',
} as const;
export type PlanExceptionKind = (typeof PLAN_EXCEPTION_KIND)[keyof typeof PLAN_EXCEPTION_KIND];

export type PlanExceptionStatus = 'open' | 'resolved';

/**
 * One operational problem of a plan; at most one row per kind, reopened when it returns.
 * PK CUSTOMER_PLAN#{planId}  SK OPS_EXCEPTION#{kind}
 * GSI2 OPS_EXCEPTION#{status} / {openedAt}#{planId}#{kind}
 * GSI1 VENDOR#{vendorId} / PLAN_EXCEPTION#{openedAt}#{planId}#{kind}, open only
 */
export interface PlanExceptionRecord {
  planId: string;
  vendorId: string;
  communityId?: string;
  kind: PlanExceptionKind;
  status: PlanExceptionStatus;
  code: string;
  message: string;
  /** First service date affected, when known. */
  affectedFromDate?: string;
  occurrences: number;
  openedAt: string;
  updatedAt: string;
  resolvedAt?: string;
}
