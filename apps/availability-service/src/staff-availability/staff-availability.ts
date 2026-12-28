import { addCivilDays, civilDatesInclusive, isValidDate, zonedClock } from '../domain/time';

/**
 * Staff self-declared day availability (Phase 8.4 G-02).
 * A record exists only after the staff member declared a day. A day with no record is
 * derived as `notConfirmed` at read time; nothing is pre-created, and no visit is ever
 * cancelled or reassigned because of a declaration.
 */
export const STAFF_AVAILABILITY_STATUS = {
  AVAILABLE: 'available',
  UNAVAILABLE: 'unavailable',
  NOT_CONFIRMED: 'notConfirmed',
} as const;

export type StaffAvailabilityStatus =
  (typeof STAFF_AVAILABILITY_STATUS)[keyof typeof STAFF_AVAILABILITY_STATUS];

export type DeclaredStaffAvailabilityStatus = Exclude<
  StaffAvailabilityStatus,
  typeof STAFF_AVAILABILITY_STATUS.NOT_CONFIRMED
>;

export const STAFF_UNAVAILABILITY_REASON = {
  LEAVE: 'leave',
  SICK: 'sick',
  PERSONAL: 'personal',
  OTHER: 'other',
} as const;

export type StaffUnavailabilityReason =
  (typeof STAFF_UNAVAILABILITY_REASON)[keyof typeof STAFF_UNAVAILABILITY_REASON];

export const STAFF_AVAILABILITY_ENTITY = 'StaffAvailability';
export const STAFF_AVAILABILITY_HISTORY_ENTITY = 'StaffAvailabilityChange';

export const STAFF_AVAILABILITY_TIME_ZONE = 'Asia/Kolkata';
export const STAFF_AVAILABILITY_NOTE_MAX = 200;

export interface StaffAvailabilityPolicy {
  /** Furthest day a staff member may declare, counted from today in the business time zone. */
  maxFutureDays: number;
  /** Widest inclusive date range one read may return. */
  maxRangeDays: number;
}

export interface StaffAvailabilityRecord {
  PK: string;
  SK: string;
  GSI1PK: string;
  GSI1SK: string;
  entityType: typeof STAFF_AVAILABILITY_ENTITY;
  vendorId: string;
  staffId: string;
  date: string;
  status: DeclaredStaffAvailabilityStatus;
  reason?: StaffUnavailabilityReason;
  note?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface StaffAvailabilityHistoryRecord {
  PK: string;
  SK: string;
  entityType: typeof STAFF_AVAILABILITY_HISTORY_ENTITY;
  vendorId: string;
  staffId: string;
  date: string;
  revision: number;
  status: DeclaredStaffAvailabilityStatus;
  previousStatus?: DeclaredStaffAvailabilityStatus;
  reason?: StaffUnavailabilityReason;
  changedAt: string;
  changedBy: string;
}

export interface StaffAvailabilityDay {
  date: string;
  staffId: string;
  status: StaffAvailabilityStatus;
  reason?: StaffUnavailabilityReason;
  note?: string;
  revision?: number;
  updatedAt?: string;
  /** False when the day is past, beyond the declaration horizon, or otherwise read-only. */
  editable: boolean;
}

export const StaffAvailabilityKeys = {
  staffPk(vendorId: string, staffId: string): string {
    return `STAFF_AVAILABILITY#VENDOR#${vendorId}#STAFF#${staffId}`;
  },
  daySk(date: string): string {
    return `DATE#${date}`;
  },
  historySk(date: string, revision: number): string {
    return `HISTORY#${date}#${String(revision).padStart(6, '0')}`;
  },
  vendorIndexPk(vendorId: string): string {
    return `STAFF_AVAILABILITY#VENDOR#${vendorId}`;
  },
  vendorIndexSk(date: string, staffId: string): string {
    return `DATE#${date}#STAFF#${staffId}`;
  },
};

export function businessToday(now: Date): string {
  return zonedClock(STAFF_AVAILABILITY_TIME_ZONE, now).date;
}

export function isDeclarableDate(date: string, now: Date, policy: StaffAvailabilityPolicy): boolean {
  const today = businessToday(now);
  return isValidDate(date) && date >= today && date <= addCivilDays(today, policy.maxFutureDays);
}

/** Inclusive date list, or a reason the range is unacceptable. */
export function rangeDates(
  fromDate: string,
  toDate: string,
  policy: StaffAvailabilityPolicy,
): { dates: string[] } | { error: string } {
  if (!isValidDate(fromDate) || !isValidDate(toDate)) return { error: 'fromDate and toDate must be YYYY-MM-DD dates' };
  if (toDate < fromDate) return { error: 'toDate must not be before fromDate' };
  const dates = civilDatesInclusive(fromDate, toDate);
  if (dates.length > policy.maxRangeDays) {
    return { error: `Date range must not exceed ${policy.maxRangeDays} days` };
  }
  return { dates };
}

export function toDay(
  staffId: string,
  date: string,
  record: StaffAvailabilityRecord | undefined,
  now: Date,
  policy: StaffAvailabilityPolicy,
): StaffAvailabilityDay {
  const editable = isDeclarableDate(date, now, policy);
  if (!record) {
    return { date, staffId, status: STAFF_AVAILABILITY_STATUS.NOT_CONFIRMED, editable };
  }
  return {
    date,
    staffId,
    status: record.status,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.note ? { note: record.note } : {}),
    revision: record.revision,
    updatedAt: record.updatedAt,
    editable,
  };
}
