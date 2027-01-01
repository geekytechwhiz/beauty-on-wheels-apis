import { resolveVendorTimezone } from './vendor-operations-summary';

describe('resolveVendorTimezone', () => {
  it('requires a single valid IANA timezone and never invents UTC', () => {
    expect(resolveVendorTimezone(['Asia/Kolkata', ' Asia/Kolkata '])).toBe('Asia/Kolkata');
    expect(() => resolveVendorTimezone([])).toThrow(/could not be resolved/);
    expect(() => resolveVendorTimezone(['Asia/Kolkata', 'America/New_York'])).toThrow(/conflicting/);
    expect(() => resolveVendorTimezone(['Not/AZone'])).toThrow(/IANA/);
  });
});
