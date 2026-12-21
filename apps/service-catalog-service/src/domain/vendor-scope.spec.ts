import { NotFoundError } from '@api-hub/utils';

import { assertVendorOwner, requireVendorId } from './vendor-scope';

describe('vendor-scope', () => {
  it('requires a non-empty vendorId query value', () => {
    expect(() => requireVendorId('')).toThrow(/vendorId query parameter is required/);
    expect(requireVendorId(' vendor-1 ')).toBe('vendor-1');
  });

  it('hides cross-vendor access as not found', () => {
    expect(() => assertVendorOwner('vendor-a', 'vendor-b', 'Offering', 'off-1'))
      .toThrow(NotFoundError);
    expect(() => assertVendorOwner('vendor-a', 'vendor-a', 'Offering', 'off-1'))
      .not.toThrow();
  });
});
