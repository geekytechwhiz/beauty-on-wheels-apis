import { BaseError } from '@api-hub/utils';
import {
  ENTITLEMENT_POLICY,
  visitsPerCycleRange,
  type ServiceRecurrence,
  type ServiceWeekday,
  type VisitRange,
} from '@api-hub/event-platform';

interface RecurringService {
  serviceKey: string;
  /** Not entered by the admin when the rule decides the count; see `withDerivedEntitlement`. */
  visitsPerPeriod?: number;
  recurrence?: ServiceRecurrence;
}

export interface RecurringPackage {
  billingPeriod: string;
  includedServices: ReadonlyArray<RecurringService>;
  visitWindows?: ReadonlyArray<{ visitWindowId: string; preferredDays?: readonly string[] }>;
}

function invalid(message: string): never {
  throw new BaseError(message, 400, 'VALIDATION_ERROR');
}

function decidesCount(rule: ServiceRecurrence | undefined): rule is ServiceRecurrence {
  return rule?.entitlementPolicy === ENTITLEMENT_POLICY.EVERY_OCCURRENCE;
}

/** Visits a customer gets per billing cycle: one number for a fixed count, a calendar-dependent range for a rule. */
export function entitlementRange(service: RecurringService, billingPeriod: string): VisitRange {
  const fixed = service.visitsPerPeriod ?? 0;
  return (decidesCount(service.recurrence) && visitsPerCycleRange(service.recurrence, billingPeriod)) || { min: fixed, max: fixed };
}

/**
 * Stores the guaranteed minimum as `visitsPerPeriod` on rule-based services, so clients that only know
 * that field never promise more than every cycle delivers. A different number from the admin is a conflict.
 */
export function withDerivedEntitlement<S extends RecurringService>(service: S, billingPeriod: string): S & { visitsPerPeriod: number } {
  const { serviceKey, visitsPerPeriod, recurrence } = service;
  if (!decidesCount(recurrence)) {
    if (visitsPerPeriod === undefined) invalid(`Service ${serviceKey}: visitsPerPeriod is required for a fixed number of visits`);
    return { ...service, visitsPerPeriod: visitsPerPeriod as number };
  }
  const range = visitsPerCycleRange(recurrence, billingPeriod);
  if (!range || range.min === 0) {
    return invalid(`Service ${serviceKey}: a rule for every ${recurrence.interval} week(s) cannot be sold with ${billingPeriod} billing`);
  }
  return { ...service, visitsPerPeriod: range.min };
}

/** An admin number that contradicts the rule is refused, never silently replaced. */
export function assertNoEntitlementConflict(service: RecurringService, billingPeriod: string): void {
  if (!decidesCount(service.recurrence) || service.visitsPerPeriod === undefined) return;
  const range = visitsPerCycleRange(service.recurrence, billingPeriod);
  if (range && service.visitsPerPeriod !== range.min) {
    invalid(
      `Service ${service.serviceKey}: the rule gives ${range.min} to ${range.max} visits per ${billingPeriod} cycle, not ${service.visitsPerPeriod}; omit visitsPerPeriod or use entitlementPolicy fixedPerBillingCycle`,
    );
  }
}

/** Checks the rules against the rest of the merged package, because its parts can be edited separately. */
export function assertPackageRecurrence(pkg: RecurringPackage): void {
  const rules = pkg.includedServices.flatMap(({ recurrence }) => (recurrence ? [recurrence] : []));
  if (rules.length > 0 && pkg.billingPeriod === 'yearly') {
    invalid('Recurrence rules are not available with yearly billing: capacity is reserved six months ahead');
  }
  for (const service of pkg.includedServices) {
    const { serviceKey, visitsPerPeriod = 0, recurrence } = service;
    if (!recurrence) continue;
    const range = visitsPerCycleRange(recurrence, pkg.billingPeriod);
    if (!range || range.min === 0) {
      invalid(`Service ${serviceKey}: a rule for every ${recurrence.interval} week(s) cannot be sold with ${pkg.billingPeriod} billing`);
    }
    if (!decidesCount(recurrence) && visitsPerPeriod > range.min) {
      invalid(`Service ${serviceKey}: ${visitsPerPeriod} visits do not fit; the shortest ${pkg.billingPeriod} cycle has ${range.min} eligible dates`);
    }
    for (const window of pkg.visitWindows ?? []) {
      if (!window.preferredDays?.length) continue;
      const missing = missingDays(recurrence, window.preferredDays);
      if (missing) invalid(`Service ${serviceKey}: visit window ${window.visitWindowId} ${missing}`);
    }
  }
  const chosen = rules.filter((rule) => !rule.daysOfWeek);
  if (chosen.length > 0 && (chosen.length < rules.length || new Set(chosen.map((rule) => rule.visitsPerWeek)).size > 1)) {
    invalid('One customer day choice applies to the whole package: rules must all let the customer choose the same number of days, or all fix their days');
  }
}

/** Before publishing: a fixed count must fit in the shortest billing cycle on the days each window offers. */
export function assertFixedCountsFit(pkg: RecurringPackage): void {
  for (const window of pkg.visitWindows ?? []) {
    const daysOfWeek = [...new Set(window.preferredDays ?? [])] as ServiceWeekday[];
    const range = visitsPerCycleRange({ interval: 1, visitsPerWeek: daysOfWeek.length, daysOfWeek }, pkg.billingPeriod);
    if (!range) continue;
    for (const service of pkg.includedServices) {
      if (service.recurrence || (service.visitsPerPeriod ?? 0) <= range.min) continue;
      invalid(
        `Service ${service.serviceKey}: ${service.visitsPerPeriod} visits do not fit in visit window ${window.visitWindowId}; the shortest ${pkg.billingPeriod} cycle has ${range.min} service dates`,
      );
    }
  }
}

function missingDays(rule: ServiceRecurrence, offered: readonly string[]): string | undefined {
  if (!rule.daysOfWeek) {
    return offered.length < rule.visitsPerWeek ? `offers ${offered.length} day(s), but ${rule.visitsPerWeek} visits a week are due` : undefined;
  }
  const absent = rule.daysOfWeek.filter((day) => !offered.includes(day));
  return absent.length > 0 ? `does not offer ${absent.join(', ')}` : undefined;
}

/** False when the days left in a window can no longer satisfy every rule of the package. */
export function daysServeRecurrence(services: ReadonlyArray<{ recurrence?: ServiceRecurrence }>, offered: readonly string[]): boolean {
  return services.every(({ recurrence }) => !recurrence || missingDays(recurrence, offered) === undefined);
}
