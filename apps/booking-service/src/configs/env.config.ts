function positiveInt(value: string | undefined, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

/**
 * Lambda env vars share a 4 KB limit, so deployed stacks set one name prefix per
 * target service instead of one variable per function. An explicit
 * `<NAME>_FUNCTION` variable still wins (local runs, tests, one-off overrides).
 */
export const FUNCTION_PREFIX_KEY = {
  VENDOR: 'VENDOR_FUNCTION_PREFIX',
  AVAILABILITY: 'AVAILABILITY_FUNCTION_PREFIX',
} as const;
type FunctionPrefixKey = (typeof FUNCTION_PREFIX_KEY)[keyof typeof FUNCTION_PREFIX_KEY];

export function resolveFunctionName(
  source: NodeJS.ProcessEnv,
  explicitKey: string,
  prefixKey: FunctionPrefixKey,
  suffix: string,
): string {
  const explicit = (source[explicitKey] ?? '').trim();
  if (explicit) return explicit;
  const prefix = (source[prefixKey] ?? '').trim();
  return prefix ? `${prefix}${suffix}` : '';
}

const vendorFn = (key: string, suffix: string) =>
  resolveFunctionName(process.env, key, FUNCTION_PREFIX_KEY.VENDOR, suffix);
const availabilityFn = (key: string, suffix: string) =>
  resolveFunctionName(process.env, key, FUNCTION_PREFIX_KEY.AVAILABILITY, suffix);

export const env = {
  SERVICE_NAME: process.env.SERVICE_NAME || '',
  LOG_LEVEL: process.env.LOG_LEVEL || 'info',
  DYNAMODB_TABLE_NAME: process.env.DYNAMODB_TABLE_NAME || '',
  EVENT_BUS_NAME: process.env.EVENT_BUS_NAME || '',
  CATALOG_BASE_URL: process.env.CATALOG_BASE_URL || '',
  VENDOR_BASE_URL: process.env.VENDOR_BASE_URL || '',
  VENDOR_CHECKOUT_ELIGIBILITY_FUNCTION: vendorFn('VENDOR_CHECKOUT_ELIGIBILITY_FUNCTION', 'getCheckoutEligibility'),
  VENDOR_OPERATIONAL_ACCESS_FUNCTION: vendorFn('VENDOR_OPERATIONAL_ACCESS_FUNCTION', 'getOperationalAccess'),
  VENDOR_SCHEDULING_CREWS_FUNCTION: vendorFn('VENDOR_SCHEDULING_CREWS_FUNCTION', 'listSchedulingCrews'),
  VENDOR_COMMITMENT_SUPPLY_FUNCTION: vendorFn('VENDOR_COMMITMENT_SUPPLY_FUNCTION', 'getCapacityCommitmentSupply'),
  VENDOR_RESERVE_CAPACITY_FUNCTION: vendorFn('VENDOR_RESERVE_CAPACITY_FUNCTION', 'reserveSoldCapacity'),
  VENDOR_HOLD_CAPACITY_FUNCTION: vendorFn('VENDOR_HOLD_CAPACITY_FUNCTION', 'holdSoldCapacity'),
  VENDOR_CONFIRM_CAPACITY_FUNCTION: vendorFn('VENDOR_CONFIRM_CAPACITY_FUNCTION', 'confirmSoldCapacity'),
  VENDOR_RELEASE_CAPACITY_FUNCTION: vendorFn('VENDOR_RELEASE_CAPACITY_FUNCTION', 'releaseSoldCapacity'),
  VENDOR_RESERVE_VISIT_CAPACITY_FUNCTION: vendorFn('VENDOR_RESERVE_VISIT_CAPACITY_FUNCTION', 'reserveVisitSoldCapacity'),
  VENDOR_RELEASE_VISIT_CAPACITY_FUNCTION: vendorFn('VENDOR_RELEASE_VISIT_CAPACITY_FUNCTION', 'releaseVisitSoldCapacity'),
  VISIT_RESCHEDULE_MAX_SHIFT_DAYS: process.env.VISIT_RESCHEDULE_MAX_SHIFT_DAYS || '7',
  VISIT_TRANSFER_MAX_ATTEMPTS: process.env.VISIT_TRANSFER_MAX_ATTEMPTS || '6',
  USER_BASE_URL: process.env.USER_BASE_URL || '',
  VEHICLE_BASE_URL: process.env.VEHICLE_BASE_URL || '',
  AVAILABILITY_BASE_URL: process.env.AVAILABILITY_BASE_URL || '',
  AVAILABILITY_RESERVE_BOOKING_FUNCTION: availabilityFn('AVAILABILITY_RESERVE_BOOKING_FUNCTION', 'reserveBooking'),
  AVAILABILITY_CONSUME_HOLD_FUNCTION: availabilityFn('AVAILABILITY_CONSUME_HOLD_FUNCTION', 'consumeHold'),
  AVAILABILITY_RELEASE_ALLOCATION_FUNCTION: availabilityFn('AVAILABILITY_RELEASE_ALLOCATION_FUNCTION', 'releaseAllocation'),
  /**
   * When true, community bookings require an active offering-community mapping.
   * Leave false until GSI3 is ACTIVE and the backfill has been verified.
   */
  COMMUNITY_OFFERING_ENFORCEMENT: process.env.COMMUNITY_OFFERING_ENFORCEMENT || 'false',
  /**
   * When true, customers may complete sandbox payments through
   * POST /bookings/{bookingId}/payments/{paymentId}/sandbox-complete.
   * Forced off for prod/production stages regardless of this flag.
   */
  PAYMENT_SANDBOX_ENABLED: process.env.PAYMENT_SANDBOX_ENABLED || 'true',
  /**
   * Local/test escape hatch for exercising the online choice before a payment
   * provider is available. It is deliberately forbidden in production.
   */
  ALLOW_UNPAID_ONLINE_BOOKING: process.env.ALLOW_UNPAID_ONLINE_BOOKING || 'false',
  /** SANDBOX | RAZORPAY. RAZORPAY requires key/secret; falls back to SANDBOX when unset. */
  PAYMENT_PROVIDER: process.env.PAYMENT_PROVIDER || 'SANDBOX',
  RAZORPAY_KEY_ID: process.env.RAZORPAY_KEY_ID || '',
  RAZORPAY_KEY_SECRET: process.env.RAZORPAY_KEY_SECRET || '',
  RAZORPAY_WEBHOOK_SECRET: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  /**
   * Private bucket for visit completion evidence and issue attachments.
   * Empty means upload-url routes answer 501 and completion is checklist-only.
   */
  EVIDENCE_BUCKET: process.env.EVIDENCE_BUCKET || '',
  EVIDENCE_UPLOAD_URL_EXPIRY: positiveInt(process.env.EVIDENCE_UPLOAD_URL_EXPIRY, 900, 3600),
  AWS_REGION: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
  STAGE: process.env.STAGE || process.env.AWS_STAGE || '',
};

export function isProductionStage(stage = env.STAGE): boolean {
  return ['prod', 'production'].includes(stage.trim().toLowerCase());
}

export function isUnpaidOnlineBookingEnabled(): boolean {
  const enabled = (process.env.ALLOW_UNPAID_ONLINE_BOOKING
    ?? env.ALLOW_UNPAID_ONLINE_BOOKING
    ?? 'false').trim().toLowerCase() === 'true';
  const stage = process.env.STAGE ?? process.env.AWS_STAGE ?? env.STAGE;
  return enabled && !isProductionStage(stage);
}

/** Fails Lambda initialization rather than permitting a production bypass. */
export function validatePaymentConfiguration(input = {
  stage: env.STAGE,
  allowUnpaidOnlineBooking: env.ALLOW_UNPAID_ONLINE_BOOKING,
}): void {
  if (
    isProductionStage(input.stage)
    && input.allowUnpaidOnlineBooking.trim().toLowerCase() === 'true'
  ) {
    throw new Error('ALLOW_UNPAID_ONLINE_BOOKING must not be enabled in production');
  }
}

validatePaymentConfiguration();
