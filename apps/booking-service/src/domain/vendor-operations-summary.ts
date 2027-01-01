import { BookingError } from '../errors';

export function assertIanaTimezone(value: string, field = 'timezone'): string {
  const timezone = value.trim();
  if (!timezone) {
    throw new BookingError(
      'VENDOR_TIMEZONE_UNRESOLVED',
      'Vendor timezone could not be resolved',
      409,
      field,
      false,
    );
  }
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
  } catch {
    throw new BookingError(
      'VENDOR_TIMEZONE_INVALID',
      'Vendor timezone is not a valid IANA time zone',
      409,
      field,
      false,
    );
  }
  return timezone;
}

/**
 * Resolves the vendor operational timezone from real stored schedule timezones.
 * Does not fall back to Lambda UTC or a hard-coded zone.
 */
export function resolveVendorTimezone(candidates: readonly (string | undefined)[]): string {
  const unique = [...new Set(
    candidates
      .map((value) => value?.trim())
      .filter((value): value is string => Boolean(value)),
  )];
  if (unique.length === 0) {
    throw new BookingError(
      'VENDOR_TIMEZONE_UNRESOLVED',
      'Vendor timezone could not be resolved from stored schedules',
      409,
      'timezone',
      false,
    );
  }
  if (unique.length > 1) {
    throw new BookingError(
      'VENDOR_TIMEZONE_AMBIGUOUS',
      'Vendor has conflicting timezones across scheduled work',
      409,
      'timezone',
      false,
    );
  }
  return assertIanaTimezone(unique[0]);
}
