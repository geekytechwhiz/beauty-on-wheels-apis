import { InvokeCommand } from '@aws-sdk/client-lambda';

import { loadCapacityV2Config } from '../configs/capacity-v2.config';
import { env } from '../configs/env.config';
import { deterministicVisitId, visitsFromManifest } from '../domain/manifest-visits';
import { entitledVisits } from '../domain/v2-visit-rules';
import {
  confirmPlanRenewalCycle,
  getPlanPaymentDisposition,
  handleRazorpayWebhook,
  releasePlanRenewalCycles,
} from '../handlers/plan-checkout-v2';
import {
  CapacityOutcomeUnknownError,
  CapacityReservationRejectedError,
  LambdaCapacityReservationGateway,
} from '../integrations/capacity-reservation.client';
import type { CustomerPlanRecord, PlanPaymentRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import { CHECKOUT_STATE, type CheckoutState } from '../types/plan-checkout.types';
import { dispositionOf, setPlanCheckoutV2ServiceForTests, type PlanCheckoutV2Service } from './plan-checkout-v2.service';
import { FakeAvailability } from './plan-checkout-v2.test-helper';

const functions = {
  AVAILABILITY_PREPARE_ALLOCATION_FUNCTION: 'aps1dev-availability-api-dev-preparePlanAllocation',
  AVAILABILITY_HOLD_PLAN_CAPACITY_FUNCTION: 'aps1dev-availability-api-dev-holdPlanCapacity',
};

describe('capacity V2 configuration', () => {
  it('defaults to the legacy engine and manual review of late payments', () => {
    expect(loadCapacityV2Config({ STAGE: 'dev' })).toMatchObject({
      engine: 'legacy',
      latePaymentPolicy: 'manualReview',
      minHoldRemainingSeconds: 300,
      paymentPendingGraceSeconds: 1800,
      materializationChunkSize: 40,
    });
  });

  it('refuses v2 on production stages and refuses unknown engines', () => {
    expect(() => loadCapacityV2Config({ STAGE: 'prod', CAPACITY_ENGINE: 'v2' })).toThrow(/not permitted on production/);
    expect(() => loadCapacityV2Config({ STAGE: 'production', CAPACITY_ENGINE: 'v2' })).toThrow(/not permitted on production/);
    expect(() => loadCapacityV2Config({ STAGE: 'dev', CAPACITY_ENGINE: 'V2!' })).toThrow(/CAPACITY_ENGINE must be/);
  });

  it('requires explicit business approval before automatic late-payment refunds', () => {
    expect(() => loadCapacityV2Config({ STAGE: 'dev', LATE_PAYMENT_RECOVERY_POLICY: 'refund' })).toThrow(/LATE_PAYMENT_REFUND_APPROVED/);
    expect(() => loadCapacityV2Config({ STAGE: 'dev', LATE_PAYMENT_RECOVERY_POLICY: 'refundEverything' })).toThrow();
    expect(loadCapacityV2Config({ STAGE: 'dev', LATE_PAYMENT_RECOVERY_POLICY: 'refund', LATE_PAYMENT_REFUND_APPROVED: 'true' }).latePaymentPolicy).toBe('refund');
  });

  it('clamps tunables so a transaction never exceeds DynamoDB limits', () => {
    const config = loadCapacityV2Config({ STAGE: 'dev', VISIT_MATERIALIZATION_CHUNK_SIZE: '500', CHECKOUT_MIN_HOLD_REMAINING_SECONDS: '5' });
    expect(config.materializationChunkSize).toBe(45);
    expect(config.minHoldRemainingSeconds).toBe(60);
  });
});

describe('LambdaCapacityReservationGateway', () => {
  const holdInput = {
    manifestId: 'man-1', manifestChecksum: 'chk', planId: 'PL-1', customerId: 'c-1', paymentAttemptId: 'PY-1',
    paymentAssociation: 'checkout', idempotencyKey: 'hold:PY-1', correlationId: 'PY-1',
  } as const;
  const respond = (body: unknown, extra: Record<string, unknown> = {}) => ({ Payload: Buffer.from(JSON.stringify(body)), ...extra });

  function gateway(send: jest.Mock) {
    const config = loadCapacityV2Config({ STAGE: 'dev', ...functions });
    return new LambdaCapacityReservationGateway({ send } as never, () => config);
  }

  it('invokes only the configured Availability function, synchronously, with the request payload', async () => {
    const send = jest.fn().mockResolvedValue(respond({ data: { reservationId: 'res-1', status: 'held' } }));
    await expect(gateway(send).hold(holdInput)).resolves.toMatchObject({ reservationId: 'res-1' });
    const command = send.mock.calls[0][0] as InvokeCommand;
    expect(command).toBeInstanceOf(InvokeCommand);
    expect(command.input).toMatchObject({ FunctionName: functions.AVAILABILITY_HOLD_PLAN_CAPACITY_FUNCTION, InvocationType: 'RequestResponse' });
    expect(JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString())).toEqual(holdInput);
  });

  it('keeps Availability business rejections definitive and maps 5xx rejections to 503', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce(respond({ error: { code: 'CAPACITY_UNAVAILABLE', message: 'full', statusCode: 409 } }))
      .mockResolvedValueOnce(respond({ error: { code: 'INTERNAL', message: 'x', statusCode: 500 } }));
    const client = gateway(send);
    await expect(client.hold(holdInput)).rejects.toMatchObject({ code: 'CAPACITY_UNAVAILABLE', statusCode: 409 });
    const error = await client.hold(holdInput).catch((e) => e);
    expect(error).toBeInstanceOf(CapacityReservationRejectedError);
    expect(error.statusCode).toBe(503);
  });

  it.each([
    ['a network failure', () => Promise.reject(Object.assign(new Error('socket'), { name: 'TimeoutError' }))],
    ['an unhandled function error', () => Promise.resolve({ FunctionError: 'Unhandled', Payload: Buffer.from('{}') })],
    ['an unparseable payload', () => Promise.resolve({ Payload: Buffer.from('not json') })],
    ['a payload without data', () => Promise.resolve({ Payload: Buffer.from('{}') })],
  ])('treats %s as outcome unknown (retryable), never as a rejection', async (_label, impl) => {
    const error = await gateway(jest.fn().mockImplementation(impl)).hold(holdInput).catch((e) => e);
    expect(error).toBeInstanceOf(CapacityOutcomeUnknownError);
    expect(error).toMatchObject({ code: 'CAPACITY_OUTCOME_UNKNOWN', statusCode: 503 });
  });

  it('reports missing configuration or IAM denial as misconfiguration, not as a capacity outcome', async () => {
    await expect(gateway(jest.fn()).confirm({} as never)).rejects.toMatchObject({ code: 'DEPENDENCY_MISCONFIGURED', statusCode: 500 });
    const denied = jest.fn().mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    await expect(gateway(denied).hold(holdInput)).rejects.toMatchObject({ code: 'DEPENDENCY_MISCONFIGURED' });
  });

  it('findByPaymentAttempt returns null only for RESERVATION_NOT_FOUND', async () => {
    const config = loadCapacityV2Config({ STAGE: 'dev', AVAILABILITY_GET_RESERVATION_FUNCTION: 'get' });
    const send = jest.fn()
      .mockResolvedValueOnce(respond({ error: { code: 'RESERVATION_NOT_FOUND', message: 'none', statusCode: 404 } }))
      .mockResolvedValueOnce(respond({ error: { code: 'FORBIDDEN', message: 'no', statusCode: 403 } }));
    const client = new LambdaCapacityReservationGateway({ send } as never, () => config);
    await expect(client.findByPaymentAttempt('PY-1')).resolves.toBeNull();
    await expect(client.findByPaymentAttempt('PY-1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('manifest visit materialization', () => {
  const plan = {
    planId: 'PL-1', customerId: 'c-1', vendorId: 'vendor-1', packageId: 'pkg', offeringId: 'pkg', vehicleId: 'veh', vehicleType: 'SEDAN',
    status: 'PENDING_PAYMENT', paymentStatus: 'PENDING', billingPeriod: 'monthly', cadence: 'MONTHLY', remainingVisits: 12, entitlements: [],
    includedServices: [{ name: 'Exterior wash', serviceKey: 'exterior-wash', categoryId: 'wash', visitsPerPeriod: 12, durationMinutes: 10 }],
    visitWindowId: 'morning', location: { fulfilmentType: 'community', communityId: 'community-1' },
    pricingSnapshot: { totalAmount: 1999, totalMinor: 1999, currency: 'INR' }, autoRenew: true, version: 1, createdAt: '', updatedAt: '',
  } as unknown as CustomerPlanRecord;

  async function manifest() {
    const availability = new FakeAvailability(() => new Date('2026-12-22T00:00:00Z'), 480);
    const { manifestId } = await availability.prepare({
      planId: 'PL-1', customerId: 'c-1', communityId: 'community-1', offeringId: 'pkg', vehicleType: 'SEDAN', visitWindowId: 'morning',
      planningStartDate: '2026-12-23', autoRenew: true, idempotencyKey: 'p', correlationId: 'p',
    });
    return availability.getManifest(manifestId);
  }

  it('produces identical rows for identical input, so a retried chunk is a no-op', async () => {
    const input = { plan, manifest: await manifest(), reservationId: 'res-1', paidBillingCycles: [1], now: '2026-12-22T00:00:00.000Z' };
    expect(visitsFromManifest(input)).toEqual(visitsFromManifest(input));
    expect(deterministicVisitId('PL-1', 'occ-1', '2026-12-23')).toBe(deterministicVisitId('PL-1', 'occ-1', '2026-12-23'));
    expect(deterministicVisitId('PL-1', 'occ-1', '2026-12-23')).toMatch(/^VI-20261223-\d{24}$/);
    expect(deterministicVisitId('PL-1', 'occ-1', '2026-12-23')).not.toBe(deterministicVisitId('PL-2', 'occ-1', '2026-12-23'));
  });

  it('refuses a manifest with a missing line rather than materializing a partial plan', async () => {
    const full = await manifest();
    const broken = { ...full, lines: full.lines.filter((line) => line.ordinal !== 7) };
    expect(() => visitsFromManifest({ plan, manifest: broken, reservationId: 'r', paidBillingCycles: [1], now: '' }))
      .toThrow(expect.objectContaining({ code: 'MANIFEST_INCOMPLETE', statusCode: 503 }));
  });

  it('counts only paid V2 visits towards entitlement while legacy visits always count', async () => {
    const visits = visitsFromManifest({ plan, manifest: await manifest(), reservationId: 'r', paidBillingCycles: [1], now: '' });
    const legacy = { visitId: 'legacy', status: 'SCHEDULED' } as PackageVisitRecord;
    expect(entitledVisits([...visits, legacy])).toHaveLength(13);
  });
});

describe('dispositionOf', () => {
  const at = (checkoutState: CheckoutState) => ({ checkoutState } as PlanPaymentRecord);

  it.each([
    [CHECKOUT_STATE.CREATED, 'noPaymentInitiated'],
    [CHECKOUT_STATE.CAPACITY_HELD, 'noPaymentInitiated'],
    [CHECKOUT_STATE.PAYMENT_ORDER_CREATING, 'unknown'],
    [CHECKOUT_STATE.PAYMENT_PENDING, 'pending'],
    [CHECKOUT_STATE.PAYMENT_CAPTURED, 'captured'],
    [CHECKOUT_STATE.CAPACITY_CONFIRMING, 'captured'],
    [CHECKOUT_STATE.VISITS_MATERIALIZING, 'captured'],
    [CHECKOUT_STATE.LATE_PAYMENT_RECOVERY, 'captured'],
    [CHECKOUT_STATE.COMPLETED, 'captured'],
    [CHECKOUT_STATE.FAILED, 'failed'],
    [CHECKOUT_STATE.EXPIRED, 'failed'],
    [CHECKOUT_STATE.RECONCILIATION_REQUIRED, 'unknown'],
  ])('%s -> %s (Availability must never expire a hold that money may still reach)', (state, expected) => {
    expect(dispositionOf(at(state))).toBe(expected);
  });
});

describe('internal V2 handlers', () => {
  const fake = {
    disposition: jest.fn().mockResolvedValue({ paymentAttemptId: 'PY-1', disposition: 'pending' }),
    confirmRenewalCycle: jest.fn(),
    releaseRenewalCycles: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    setPlanCheckoutV2ServiceForTests(fake as unknown as PlanCheckoutV2Service);
  });
  afterAll(() => setPlanCheckoutV2ServiceForTests(undefined));

  it('refuses API Gateway shaped events (IAM invoke only)', async () => {
    await expect(getPlanPaymentDisposition({ httpMethod: 'POST', body: '{}' })).resolves.toEqual({
      error: { code: 'FORBIDDEN', message: 'getPlanPaymentDisposition is internal', statusCode: 403 },
    });
    await expect(getPlanPaymentDisposition({ requestContext: {}, paymentAttemptId: 'PY-1' })).resolves.toMatchObject({ error: { statusCode: 403 } });
    expect(fake.disposition).not.toHaveBeenCalled();
  });

  it('returns {data} for a valid internal call', async () => {
    await expect(getPlanPaymentDisposition({ paymentAttemptId: 'PY-1' })).resolves.toEqual({ data: { paymentAttemptId: 'PY-1', disposition: 'pending' } });
  });

  it('validates renewal input before touching the service', async () => {
    await expect(confirmPlanRenewalCycle({ planId: 'PL-1', billingCycle: 1, confirmationReference: 'x', idempotencyKey: 'k' }))
      .resolves.toMatchObject({ error: { code: 'VALIDATION_ERROR', statusCode: 400, retryable: false } });
    await expect(releasePlanRenewalCycles({ planId: 'PL-1', fromBillingCycle: 2, reason: 'because', idempotencyKey: 'k' }))
      .resolves.toMatchObject({ error: { code: 'VALIDATION_ERROR', statusCode: 400 } });
    expect(fake.confirmRenewalCycle).not.toHaveBeenCalled();
    expect(fake.releaseRenewalCycles).not.toHaveBeenCalled();
  });

  it('maps unexpected failures to a retryable 503 without leaking internals', async () => {
    fake.disposition.mockRejectedValueOnce(new Error('secret connection string'));
    await expect(getPlanPaymentDisposition({ paymentAttemptId: 'PY-1' })).resolves.toEqual({
      error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'getPlanPaymentDisposition failed', statusCode: 503, retryable: true },
    });
  });

  it('webhook handler answers 400 to an unsigned body without processing it', async () => {
    const previous = env.RAZORPAY_WEBHOOK_SECRET;
    env.RAZORPAY_WEBHOOK_SECRET = 'whsec_unit_only';
    try {
      const response = await handleRazorpayWebhook({ body: '{"event":"payment.captured"}', headers: { 'X-Razorpay-Signature': 'forged' } });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'PAYMENT_SIGNATURE_INVALID' } });
      expect(response.body).not.toContain('whsec_unit_only');
    } finally {
      env.RAZORPAY_WEBHOOK_SECRET = previous;
    }
  });
});
