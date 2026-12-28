/**
 * Compatibility between what a package promises (visit windows, weekdays, visit
 * length) and what linked vendor commitments can serve. Used when an operator
 * opens sales and when customers read a package, so an impossible weekday or
 * time window is found long before payment.
 *
 * Matching rule: a package window lists alternative days. A commitment is
 * compatible when it serves at least one of them and its daily hours overlap the
 * window for at least the longest single visit. Capacity is not judged here;
 * Vendor (legacy) and Availability (V2) stay authoritative for it.
 */

import type { ServiceRecurrence } from '@api-hub/event-platform';

import { daysServeRecurrence } from './package-recurrence';

export const SERVICE_DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
export type ServiceDay = (typeof SERVICE_DAYS)[number];

const FULL_DAY_NAMES: Record<string, ServiceDay> = {
  MONDAY: 'MON',
  TUESDAY: 'TUE',
  WEDNESDAY: 'WED',
  THURSDAY: 'THU',
  FRIDAY: 'FRI',
  SATURDAY: 'SAT',
  SUNDAY: 'SUN',
};

/** MON and MONDAY are the same day. Anything else is undefined; callers must reject it. */
export function normalizeServiceDay(value: unknown): ServiceDay | undefined {
  if (typeof value !== 'string') return undefined;
  const day = value.trim().toUpperCase();
  if ((SERVICE_DAYS as readonly string[]).includes(day)) return day as ServiceDay;
  return FULL_DAY_NAMES[day];
}

/** Commitment facts copied onto the sales control when it is saved. */
export interface SalesControlSupply {
  commitmentId: string;
  vendorId: string;
  /** Inclusive civil dates. */
  startDate: string;
  endDate: string;
  /** Absent means every day. */
  daysOfWeek?: ServiceDay[];
  /** Absent only when Vendor did not report hours; hours are then not judged. */
  dailyWindow?: { startTime: string; endTime: string };
}

export const SUPPLY_MISMATCH = {
  INCOMPATIBLE_SERVICE_DAYS: 'incompatibleServiceDays',
  INCOMPATIBLE_SERVICE_WINDOW: 'incompatibleServiceWindow',
} as const;
export type SupplyMismatch = (typeof SUPPLY_MISMATCH)[keyof typeof SUPPLY_MISMATCH];

export const OPERATIONAL_READINESS = {
  /** Days and hours match a linked commitment. Dated capacity is still checked by Availability. */
  COMPATIBLE: 'compatible',
  PACKAGE_NOT_PUBLISHED: 'packageNotPublished',
  NO_VENDOR_COMMITMENT: 'noVendorCommitment',
  COMMITMENT_ENDED: 'commitmentEnded',
  ...SUPPLY_MISMATCH,
  /** Saved before supply facts were recorded; save the sales control again to evaluate it. */
  NOT_EVALUATED: 'notEvaluated',
} as const;
export type OperationalReadinessStatus = (typeof OPERATIONAL_READINESS)[keyof typeof OPERATIONAL_READINESS];

export interface PackageWindow {
  visitWindowId: string;
  allDay?: boolean;
  startTime?: string;
  endTime?: string;
  preferredDays?: readonly string[];
}

export interface WindowSupply {
  visitWindowId: string;
  /** Package days that at least one commitment serves inside the window. */
  servedDays: ServiceDay[];
  mismatch?: SupplyMismatch;
}

export interface OperationalReadiness {
  status: OperationalReadinessStatus;
  visitWindows: WindowSupply[];
}

function minutes(clock: string): number {
  const [hours, mins] = clock.split(':').map(Number);
  return hours * 60 + mins;
}

/** Longest single visit in the package; services on one date may be sequenced but never split. */
export function longestVisitMinutes(services: ReadonlyArray<{ durationMinutes?: number }>): number {
  return services.reduce((longest, service) => Math.max(longest, service.durationMinutes ?? 0), 0);
}

export function windowFitsVisit(window: PackageWindow, visitMinutes: number): boolean {
  if (window.allDay || !window.startTime || !window.endTime) return true;
  return minutes(window.endTime) - minutes(window.startTime) >= visitMinutes;
}

function hoursCompatible(window: PackageWindow, supply: SalesControlSupply, visitMinutes: number): boolean {
  if (window.allDay || !window.startTime || !window.endTime || !supply.dailyWindow) return true;
  const overlap =
    Math.min(minutes(window.endTime), minutes(supply.dailyWindow.endTime)) -
    Math.max(minutes(window.startTime), minutes(supply.dailyWindow.startTime));
  return overlap >= Math.max(1, visitMinutes);
}

export function evaluateWindowSupply(
  window: PackageWindow,
  supply: readonly SalesControlSupply[],
  visitMinutes: number,
  services: ReadonlyArray<{ recurrence?: ServiceRecurrence }> = [],
): WindowSupply {
  const days = (window.preferredDays ?? []).flatMap((day) => normalizeServiceDay(day) ?? []);
  const byDay = supply.filter((entry) => !entry.daysOfWeek || days.some((day) => entry.daysOfWeek!.includes(day)));
  if (byDay.length === 0) {
    return { visitWindowId: window.visitWindowId, servedDays: [], mismatch: SUPPLY_MISMATCH.INCOMPATIBLE_SERVICE_DAYS };
  }
  const usable = byDay.filter((entry) => hoursCompatible(window, entry, visitMinutes));
  if (usable.length === 0) {
    return { visitWindowId: window.visitWindowId, servedDays: [], mismatch: SUPPLY_MISMATCH.INCOMPATIBLE_SERVICE_WINDOW };
  }
  const servedDays = days.filter((day) => usable.some((entry) => !entry.daysOfWeek || entry.daysOfWeek.includes(day)));
  // A Tuesday-and-Friday service cannot be sold on supply that works only on Tuesdays.
  if (!daysServeRecurrence(services, servedDays)) {
    return { visitWindowId: window.visitWindowId, servedDays: [], mismatch: SUPPLY_MISMATCH.INCOMPATIBLE_SERVICE_DAYS };
  }
  return { visitWindowId: window.visitWindowId, servedDays };
}

export interface SupplyPackage {
  includedServices: ReadonlyArray<{ durationMinutes?: number; recurrence?: ServiceRecurrence }>;
  visitWindows?: readonly PackageWindow[];
}

/** Admin view of whether linked supply could ever serve the published package. */
export function evaluateReadiness(input: {
  published: SupplyPackage | null;
  commitmentIds: readonly string[] | undefined;
  supply: readonly SalesControlSupply[] | undefined;
  /** Civil date in the business timezone. */
  today: string;
}): OperationalReadiness {
  const { published, commitmentIds, supply, today } = input;
  if (!published) return { status: OPERATIONAL_READINESS.PACKAGE_NOT_PUBLISHED, visitWindows: [] };
  if (commitmentIds && commitmentIds.length === 0) {
    return { status: OPERATIONAL_READINESS.NO_VENDOR_COMMITMENT, visitWindows: [] };
  }
  if (!supply) return { status: OPERATIONAL_READINESS.NOT_EVALUATED, visitWindows: [] };
  const current = supply.filter((entry) => entry.endDate >= today);
  if (current.length === 0) return { status: OPERATIONAL_READINESS.COMMITMENT_ENDED, visitWindows: [] };
  const visit = longestVisitMinutes(published.includedServices);
  const visitWindows = (published.visitWindows ?? []).map((window) => evaluateWindowSupply(window, current, visit, published.includedServices));
  if (visitWindows.some((window) => window.servedDays.length > 0)) {
    return { status: OPERATIONAL_READINESS.COMPATIBLE, visitWindows };
  }
  const hoursOnly = visitWindows.some((window) => window.mismatch === SUPPLY_MISMATCH.INCOMPATIBLE_SERVICE_WINDOW);
  return {
    status: hoursOnly ? OPERATIONAL_READINESS.INCOMPATIBLE_SERVICE_WINDOW : OPERATIONAL_READINESS.INCOMPATIBLE_SERVICE_DAYS,
    visitWindows,
  };
}

/**
 * Windows a customer may choose, with days narrowed to the ones served. Sales
 * controls saved before supply facts existed are returned unchanged. End dates
 * are not applied here: a commitment can be extended after the control was saved,
 * and the capacity owner decides that at checkout.
 */
export function servedVisitWindows<W extends PackageWindow>(
  pkg: { includedServices: SupplyPackage['includedServices']; visitWindows?: readonly W[] },
  supply: readonly SalesControlSupply[] | undefined,
): W[] | undefined {
  if (!pkg.visitWindows || !supply || supply.length === 0) return pkg.visitWindows ? [...pkg.visitWindows] : undefined;
  const visit = longestVisitMinutes(pkg.includedServices);
  return pkg.visitWindows.flatMap((window) => {
    if (!window.preferredDays?.length) return [window];
    const { servedDays } = evaluateWindowSupply(window, supply, visit, pkg.includedServices);
    return servedDays.length > 0 ? [{ ...window, preferredDays: servedDays }] : [];
  });
}

/** Civil YYYY-MM-DD in the product business timezone (Asia/Kolkata). */
export function businessDay(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
}

/** Rows that predate `capacityCommitmentIds` keep selling; an explicitly empty list never does. */
export function awaitingSupply(control: { capacityCommitmentIds?: readonly string[] }): boolean {
  return Array.isArray(control.capacityCommitmentIds) && control.capacityCommitmentIds.length === 0;
}

/** Commercial dates of the package itself; both bounds are inclusive civil days. */
export function purchasableOn(revision: { effectiveFrom?: string; effectiveUntil?: string }, nowIso: string): boolean {
  const today = businessDay(nowIso);
  return (
    (!revision.effectiveFrom || revision.effectiveFrom <= today) &&
    (!revision.effectiveUntil || revision.effectiveUntil >= today)
  );
}
