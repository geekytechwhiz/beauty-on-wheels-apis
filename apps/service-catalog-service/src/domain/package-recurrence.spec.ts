import type { ServiceRecurrence } from '@api-hub/event-platform';

import { validatePlatformPackage } from '../schemas/platform-packages.schema';
import {
  assertFixedCountsFit,
  assertNoEntitlementConflict,
  assertPackageRecurrence,
  daysServeRecurrence,
  entitlementRange,
  withDerivedEntitlement,
  type RecurringPackage,
} from './package-recurrence';

const rule = (overrides: Partial<ServiceRecurrence> = {}): ServiceRecurrence => ({
  frequency: 'weekly',
  interval: 1,
  visitsPerWeek: 2,
  daysOfWeek: ['TUE', 'FRI'],
  entitlementPolicy: 'everyOccurrence',
  ...overrides,
});

const pkg = (recurrence: ServiceRecurrence | undefined, visitsPerPeriod = 8, overrides: Partial<RecurringPackage> = {}): RecurringPackage => ({
  billingPeriod: 'monthly',
  includedServices: [{ serviceKey: 'exterior', visitsPerPeriod, ...(recurrence ? { recurrence } : {}) }],
  visitWindows: [{ visitWindowId: 'morning', preferredDays: ['TUE', 'WED', 'FRI'] }],
  ...overrides,
});

describe('package recurrence', () => {
  it('accepts a Tuesday and Friday service billed monthly', () => {
    expect(() => assertPackageRecurrence(pkg(rule()))).not.toThrow();
  });

  it('leaves packages without a rule alone, whatever they promise', () => {
    expect(() => assertPackageRecurrence(pkg(undefined, 30))).not.toThrow();
  });

  it('derives the count of a rule from the calendar, not from four weeks a month', () => {
    const service = { serviceKey: 'exterior', recurrence: rule() };
    expect(entitlementRange(service, 'monthly')).toEqual({ min: 8, max: 9 });
    expect(entitlementRange({ ...service, recurrence: rule({ daysOfWeek: ['TUE', 'WED'] }) }, 'monthly')).toEqual({ min: 8, max: 10 });
    expect(withDerivedEntitlement(service, 'monthly').visitsPerPeriod).toBe(8);
    expect(withDerivedEntitlement(service, 'weekly').visitsPerPeriod).toBe(2);
  });

  it('refuses a count that contradicts the rule instead of guessing', () => {
    expect(() => assertNoEntitlementConflict({ serviceKey: 'exterior', visitsPerPeriod: 4, recurrence: rule() }, 'monthly')).toThrow('gives 8 to 9 visits');
    expect(() => assertPackageRecurrence(pkg(rule({ entitlementPolicy: 'fixedPerBillingCycle' }), 9))).toThrow('has 8 eligible dates');
    expect(() => assertPackageRecurrence(pkg(rule({ entitlementPolicy: 'fixedPerBillingCycle' }), 4))).not.toThrow();
  });

  it('keeps a fixed count exact and checks it fits the service days before publishing', () => {
    expect(entitlementRange({ serviceKey: 'exterior', visitsPerPeriod: 4 }, 'monthly')).toEqual({ min: 4, max: 4 });
    expect(() => withDerivedEntitlement({ serviceKey: 'exterior' }, 'monthly')).toThrow('visitsPerPeriod is required');
    expect(() => assertFixedCountsFit(pkg(undefined, 12))).not.toThrow();
    expect(() => assertFixedCountsFit(pkg(undefined, 13))).toThrow('has 12 service dates');
  });

  it('refuses to publish more fixed washes than the weekend days of the shortest month', () => {
    const weekend = (visits: number) => pkg(undefined, visits, { visitWindows: [{ visitWindowId: 'weekend', preferredDays: ['SAT', 'SUN'] }] });
    expect(() => assertFixedCountsFit(weekend(8))).not.toThrow();
    expect(() => assertFixedCountsFit(weekend(10))).toThrow('10 visits do not fit in visit window weekend; the shortest monthly cycle has 8 service dates');
  });

  it('counts alternate weeks and refuses them on weekly billing', () => {
    expect(() => assertPackageRecurrence(pkg(rule({ interval: 2 }), 4))).not.toThrow();
    expect(() => assertPackageRecurrence(pkg(rule({ interval: 2 }), 2, { billingPeriod: 'weekly' }))).toThrow('cannot be sold with weekly billing');
    expect(() => assertPackageRecurrence(pkg(rule(), 2, { billingPeriod: 'weekly' }))).not.toThrow();
    expect(() => assertPackageRecurrence(pkg(rule(), 8, { billingPeriod: 'yearly' }))).toThrow('not available with yearly billing');
  });

  it('requires every visit window to offer the days of the rule', () => {
    const windows = [{ visitWindowId: 'evening', preferredDays: ['TUE', 'SAT'] }];
    expect(() => assertPackageRecurrence(pkg(rule(), 8, { visitWindows: windows }))).toThrow('evening does not offer FRI');
    expect(() => assertPackageRecurrence(pkg(rule({ visitsPerWeek: 3, daysOfWeek: undefined }), 12, { visitWindows: windows }))).toThrow('offers 2 day(s)');
  });

  it('allows one customer day choice per package', () => {
    const services = [
      { serviceKey: 'exterior', visitsPerPeriod: 8, recurrence: rule({ daysOfWeek: undefined }) },
      { serviceKey: 'interior', visitsPerPeriod: 4, recurrence: rule({ daysOfWeek: undefined, visitsPerWeek: 1 }) },
    ];
    expect(() => assertPackageRecurrence(pkg(undefined, 1, { includedServices: services }))).toThrow('One customer day choice');
  });

  it('knows when served days no longer satisfy the rule', () => {
    expect(daysServeRecurrence([{ recurrence: rule() }], ['TUE'])).toBe(false);
    expect(daysServeRecurrence([{ recurrence: rule() }, {}], ['TUE', 'FRI'])).toBe(true);
  });
});

describe('recurrence schema', () => {
  const body = (recurrence: unknown) => ({
    name: 'Shine',
    categoryId: 'cat-1',
    billingPeriod: 'monthly',
    includedServices: [{ name: 'Exterior', serviceKey: 'exterior', categoryId: 'cat-1', visitsPerPeriod: 8, durationMinutes: 10, recurrence }],
    vehiclePricing: [{ vehicleType: 'SEDAN', price: 649, durationMinutes: 80 }],
    visitWindows: [{ visitWindowId: 'morning', label: 'Morning', startTime: '06:00', endTime: '09:00', preferredDays: ['TUE', 'FRI'] }],
  });
  const validate = (recurrence: unknown) => validatePlatformPackage({ body: body(recurrence) } as never);

  it('defaults to every week', () => {
    const parsed = validate({ frequency: 'weekly', visitsPerWeek: 2, daysOfWeek: ['TUE', 'FRI'], entitlementPolicy: 'everyOccurrence' });
    expect(parsed.includedServices[0].recurrence?.interval).toBe(1);
  });

  it.each([
    ['no weekday', { daysOfWeek: [] }],
    ['a repeated weekday', { daysOfWeek: ['TUE', 'TUE'] }],
    ['an unknown weekday', { daysOfWeek: ['TUE', 'FUNDAY'] }],
    ['a day count that differs from visitsPerWeek', { daysOfWeek: ['TUE'] }],
    ['an unsupported frequency', { frequency: 'daily' }],
    ['no entitlement policy', { entitlementPolicy: undefined }],
    ['an interval beyond four weeks', { interval: 5 }],
  ])('refuses %s', (_name, change) => {
    expect(() => validate({ frequency: 'weekly', visitsPerWeek: 2, daysOfWeek: ['TUE', 'FRI'], entitlementPolicy: 'everyOccurrence', ...change })).toThrow();
  });
});
