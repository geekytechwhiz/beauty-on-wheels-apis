import { createHash } from 'crypto';

import { BookingError } from '../errors';
import { CatalogPackage, CatalogPackageVisitWindow } from '../integrations/catalog.client';
import { CreateCustomerPlanCommand } from '../schemas/customer-plans.schema';
import {
  CustomerPlanRecord,
  CustomerPlanResponse,
  PlanBillingPeriod,
  PlanCadence,
  PlanCancellation,
  PlanEntitlement,
  PlanIncludedService,
  PlanPricingSnapshot,
  PlanVisitWindow,
  VisitDay,
} from '../types/customer-plan.types';
import { addCalendarDays } from './vendor-package-visits';
import { coverageOf } from './visit-generation';
import { moneyToMinor } from './create-booking';

/**
 * Entitlements are derived from the package's included services:
 * one entitlement per service name with quantity = visitsPerPeriod.
 * remainingVisits is the sum of entitlement quantities.
 */
export function deriveEntitlements(items: CatalogPackage['items']): PlanEntitlement[] {
  const quantities = new Map<string, number>();
  for (const item of items) {
    if (item.itemType !== 'SERVICE') continue;
    quantities.set(item.refId, (quantities.get(item.refId) ?? 0) + (item.quantity ?? 1));
  }
  return [...quantities.entries()].map(([serviceId, quantity]) => ({ serviceId, quantity }));
}

export function totalVisits(entitlements: PlanEntitlement[]): number {
  return entitlements.reduce((sum, entry) => sum + entry.quantity, 0);
}

export function mapIncludedServices(pkg: CatalogPackage): PlanIncludedService[] {
  return pkg.includedServices.map((entry) => ({
    name: entry.name,
    ...(entry.description === undefined ? {} : { description: entry.description }),
    categoryId: entry.categoryId,
    ...(entry.tags === undefined ? {} : { tags: [...entry.tags] }),
    ...(entry.serviceKey === undefined ? {} : { serviceKey: entry.serviceKey }),
    visitsPerPeriod: entry.visitsPerPeriod,
    durationMinutes: entry.durationMinutes,
    ...(entry.requiredWorkers === undefined ? {} : { requiredWorkers: entry.requiredWorkers }),
    ...(entry.recurrence === undefined ? {} : { recurrence: entry.recurrence }),
  }));
}

/**
 * Prefer catalog entitlements (serviceKey-based) when present; otherwise derive
 * from package items / included service names.
 */
export function resolvePlanEntitlements(pkg: CatalogPackage): PlanEntitlement[] {
  if (pkg.entitlements && pkg.entitlements.length > 0) {
    return pkg.entitlements.map((entry) => ({
      serviceId: entry.serviceId,
      quantity: entry.quantity,
    }));
  }
  if (pkg.includedServices.length > 0) {
    return pkg.includedServices.map((entry) => ({
      serviceId: entry.serviceKey ?? entry.name,
      quantity: entry.visitsPerPeriod,
    }));
  }
  return deriveEntitlements(pkg.items);
}

export function billingPeriodToCadence(billingPeriod: PlanBillingPeriod): PlanCadence {
  switch (billingPeriod) {
    case 'weekly':
      return 'WEEKLY';
    case 'monthly':
      return 'MONTHLY';
    case 'yearly':
      return 'YEARLY';
    case 'oneTime':
      return 'ONE_TIME';
    default:
      return 'MONTHLY';
  }
}

export function resolveVehiclePrice(
  pkg: CatalogPackage,
  vehicleType: string,
): CatalogPackage['vehiclePricing'][number] {
  const matches = pkg.vehiclePricing.filter((entry) => entry.vehicleType === vehicleType);
  if (matches.length === 0) {
    throw new BookingError(
      'VEHICLE_TYPE_UNSUPPORTED',
      `Vehicle type ${vehicleType} is not supported on this package`,
      409,
      'vehicleId',
      false,
    );
  }
  if (matches.length > 1) {
    throw new BookingError(
      'VEHICLE_PRICE_AMBIGUOUS',
      `Vehicle type ${vehicleType} matches more than one offering price`,
      409,
      'vehicleId',
      false,
    );
  }
  return matches[0];
}

export function resolveVisitWindow(
  pkg: CatalogPackage,
  visitWindowId: string,
): PlanVisitWindow {
  if (pkg.visitWindows.length === 0) {
    throw new BookingError(
      'VISIT_WINDOW_UNAVAILABLE',
      'Package does not define visit-window preferences',
      409,
      'visitWindowId',
      false,
    );
  }
  const match = pkg.visitWindows.find((entry) => entry.visitWindowId === visitWindowId);
  if (!match) {
    throw new BookingError(
      'VISIT_WINDOW_INVALID',
      'visitWindowId is not offered on this package',
      400,
      'visitWindowId',
      false,
    );
  }
  return toPlanVisitWindow(match);
}

export function toPlanVisitWindow(window: CatalogPackageVisitWindow): PlanVisitWindow {
  if (!window.preferredDays?.length) {
    throw new BookingError(
      'SERVICE_DAYS_REQUIRED',
      'Selected visit window is missing preferredDays; catalog must publish preferredDays on the visit window',
      409,
      'visitWindowId',
      false,
    );
  }
  return {
    visitWindowId: window.visitWindowId,
    label: window.label,
    ...(window.allDay === true ? { allDay: true } : {}),
    ...(window.startTime === undefined ? {} : { startTime: window.startTime }),
    ...(window.endTime === undefined ? {} : { endTime: window.endTime }),
    preferredDays: [...window.preferredDays],
    ...(window.timezone?.trim() ? { timezone: window.timezone.trim() } : {}),
  };
}

export function assertPackageSellable(
  pkg: CatalogPackage,
  command: Pick<CreateCustomerPlanCommand, 'vendorId' | 'packageId' | 'offeringId'>,
): void {
  const offeringId = command.offeringId || command.packageId;
  if (pkg.id !== offeringId || (pkg.vendorId !== undefined && pkg.vendorId !== command.vendorId)) {
    throw new BookingError('PACKAGE_NOT_FOUND', 'Package not found for the vendor', 404, 'offeringId', false);
  }
  if (!pkg.active) {
    throw new BookingError('PACKAGE_INACTIVE', 'Package is not active', 409, 'offeringId', false);
  }
  if (totalVisits(resolvePlanEntitlements(pkg)) < 1) {
    throw new BookingError('PACKAGE_NOT_PURCHASABLE', 'Package has no service entitlements', 409, 'offeringId', false);
  }
}

export function buildPlanPricingSnapshot(
  pkg: CatalogPackage,
  vehicleType: string,
): PlanPricingSnapshot {
  const vehiclePrice = resolveVehiclePrice(pkg, vehicleType);
  const totalMinor = moneyToMinor(vehiclePrice.price);
  return {
    totalAmount: totalMinor,
    totalMinor,
    currency: pkg.currency.toUpperCase(),
    packageId: pkg.id,
    offeringId: pkg.id,
    packageName: pkg.name,
    ...(pkg.version !== undefined ? { packageVersion: pkg.version } : {}),
    vehicleType,
    durationMinutes: vehiclePrice.durationMinutes,
  };
}

 

/** Billing period end exclusive of renewals; anchored to first-job start. */
export function billingPeriodEndIso(startIso: string, billingPeriod: PlanBillingPeriod): string {
  const start = new Date(startIso);
  if (Number.isNaN(start.getTime())) {
    throw new BookingError('INVALID_BILLING_PERIOD', 'First job start time is invalid', 500);
  }
  const end = new Date(start.getTime());
  switch (billingPeriod) {
    case 'weekly':
      end.setUTCDate(end.getUTCDate() + 7);
      break;
    case 'monthly':
      addClampedMonths(end, 1);
      break;
    case 'yearly':
      addClampedMonths(end, 12);
      break;
    case 'oneTime':
      break;
    default:
      addClampedMonths(end, 1);
  }
  return end.toISOString();
}

/** 31 January plus one month is the last day of February, never early March. */
function addClampedMonths(date: Date, months: number): void {
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()));
}

/** Narrows a window to the days the customer picked. Availability checks that they suit the package's rules. */
export function selectServiceDays(window: PlanVisitWindow, days: readonly VisitDay[] | undefined): PlanVisitWindow {
  if (!days?.length) return window;
  if (days.some((day) => !window.preferredDays?.includes(day))) {
    throw new BookingError(
      'SERVICE_DAY_NOT_OFFERED',
      `Service day must be one of ${(window.preferredDays ?? []).join(', ')}`,
      409,
      days.length === 1 ? 'preferredServiceDay' : 'preferredServiceDays',
      false,
    );
  }
  return { ...window, preferredDays: [...days] };
}

/** Days the customer asked for, in either request form. Undefined when the choice was left open. */
export function chosenServiceDays(choice: { preferredServiceDay?: VisitDay; preferredServiceDays?: VisitDay[] }): VisitDay[] | undefined {
  return choice.preferredServiceDays ?? (choice.preferredServiceDay ? [choice.preferredServiceDay] : undefined);
}

/** Clients that know only one day keep seeing it. */
export function serviceDayFields(days: VisitDay[] | undefined): { preferredServiceDay?: VisitDay; preferredServiceDays?: VisitDay[] } {
  if (!days?.length) return {};
  return { ...(days.length === 1 ? { preferredServiceDay: days[0] } : {}), preferredServiceDays: days };
}

export function assertAutoRenewAllowed(pkg: CatalogPackage, autoRenew: boolean): void {
  if (autoRenew && pkg.autoRenewSupported === false) {
    throw new BookingError('AUTO_RENEW_NOT_SUPPORTED', 'This package does not support auto-renewal', 409, 'autoRenew', false);
  }
}

/** Requested start must be a day from today up to the configured limit, in the plan timezone. */
export function assertStartDateAllowed(requested: string | undefined, today: string, maxFutureStartDays: number): void {
  if (!requested) return;
  const latest = addCalendarDays(today, maxFutureStartDays);
  if (requested < today || requested > latest) {
    throw new BookingError(
      'START_DATE_NOT_PERMITTED',
      `Start date must be between ${today} and ${latest}`,
      409,
      'requestedStartDate',
      false,
    );
  }
}

export function planRequestFingerprint(command: CreateCustomerPlanCommand): string {
  return createHash('sha256').update(JSON.stringify(command)).digest('hex');
}

export function toPlanResponse(record: CustomerPlanRecord, now = new Date()): CustomerPlanResponse {
  // Owner identity and the optimistic-lock counter stay server-side.
  const {
    customerId: _customerId,
    version: _version,
    activeCheckoutAttemptId: _attempt,
    capacityReservationId: _reservation,
    capacityManifestId: _manifest,
    generationStrategy: _strategy,
    pendingScheduleChange,
    pendingSwitch: _switch,
    cancellation,
    ...response
  } = record;
  const coverage = coverageOf(record, now);
  return {
    ...response,
    ...(coverage ? { coverage } : {}),
    ...(pendingScheduleChange ? { scheduleChangePending: true } : {}),
    ...(cancellation ? { cancellation: withoutActor(cancellation) } : {}),
  };
}

function withoutActor({ actorId: _actor, ...cancellation }: PlanCancellation): Omit<PlanCancellation, 'actorId'> {
  return cancellation;
}

export function toAdminPlanResponse(
  record: CustomerPlanRecord,
): Omit<CustomerPlanRecord, 'version'> {
  const { version: _version, ...response } = record;
  return response;
}
