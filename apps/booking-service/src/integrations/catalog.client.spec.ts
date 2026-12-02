import {
  assertVendorEligibleForPackage,
  parsePlatformPackage,
} from './catalog.client';
import { BookingError } from '../errors';

const packageId = 'PA-20261129-274783547580522314875846';
const primaryVendor = 'VN-20261124-736245919078139208113833';
const fulfilmentVendor = 'VN-20261121-875151244252786277900782';

const platformPackageData = {
  packageId,
  status: 'published',
  name: 'WeekDayInterior',
  billingPeriod: 'monthly',
  currency: 'INR',
  packageVersion: 3,
  vendorId: primaryVendor,
  fulfilmentVendorIds: [primaryVendor, fulfilmentVendor],
  vehiclePricing: [
    { vehicleType: 'HATCHBACK', price: 64900, durationMinutes: 10 },
    { vehicleType: 'SEDAN', price: 74900, durationMinutes: 10 },
  ],
  includedServices: [
    {
      name: 'Cabin Vacuum and Surface Wipe',
      serviceKey: 'interior_clean',
      categoryId: 'cat-interior',
      visitsPerPeriod: 10,
      durationMinutes: 10,
    },
  ],
  visitWindows: [
    {
      visitWindowId: 'win-weekday-morn',
      label: 'Weekday Morning (06:30 - 09:30)',
      startTime: '06:30',
      endTime: '13:30',
      preferredDays: ['MON', 'WED', 'FRI'],
      timezone: 'Asia/Kolkata',
    },
  ],
};

describe('parsePlatformPackage', () => {
  it('parses an already-unwrapped catalog data payload', () => {
    const result = parsePlatformPackage(platformPackageData, packageId);

    expect(result.id).toBe(packageId);
    expect(result.vendorId).toBe(primaryVendor);
    expect(result.fulfilmentVendorIds).toEqual([primaryVendor, fulfilmentVendor]);
    expect(result.billingPeriod).toBe('monthly');
    expect(result.vehiclePricing).toHaveLength(2);
    expect(result.includedServices[0]?.serviceKey).toBe('interior_clean');
    expect(result.entitlements?.[0]).toMatchObject({
      serviceId: 'interior_clean',
      quantity: 10,
    });
  });

  it('parses a standard API envelope', () => {
    const result = parsePlatformPackage(
      { success: true, data: platformPackageData },
      packageId,
    );
    expect(result.id).toBe(packageId);
    expect(result.fulfilmentVendorIds).toContain(fulfilmentVendor);
  });

  it('rejects packages without fulfilment partners', () => {
    expect(() =>
      parsePlatformPackage(
        { ...platformPackageData, fulfilmentVendorIds: [] },
        packageId,
      ),
    ).toThrow(BookingError);
    try {
      parsePlatformPackage(
        { ...platformPackageData, fulfilmentVendorIds: [] },
        packageId,
      );
    } catch (error) {
      expect(error).toMatchObject({
        code: 'PACKAGE_NOT_FOUND',
        message: 'Package has no fulfilment partners for this community',
      });
    }
  });
});

describe('assertVendorEligibleForPackage', () => {
  const catalogPackage = parsePlatformPackage(platformPackageData, packageId);

  it('accepts the primary sales vendorId', () => {
    expect(() => assertVendorEligibleForPackage(catalogPackage, primaryVendor)).not.toThrow();
  });

  it('accepts any fulfilmentVendorId, not only the primary vendor', () => {
    expect(() =>
      assertVendorEligibleForPackage(catalogPackage, fulfilmentVendor),
    ).not.toThrow();
  });

  it('rejects a vendor that is not on the sales control', () => {
    expect(() =>
      assertVendorEligibleForPackage(catalogPackage, 'VN-not-eligible'),
    ).toThrow(BookingError);
    expect(() =>
      assertVendorEligibleForPackage(catalogPackage, 'VN-not-eligible'),
    ).toThrow(/not a fulfilment partner/);
  });
});
