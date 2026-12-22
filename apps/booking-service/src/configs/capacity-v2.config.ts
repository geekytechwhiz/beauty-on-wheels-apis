import { isProductionStage } from './env.config';

/** Which capacity engine owns a plan. Persisted on the plan at creation; absent means legacy. */
export const CAPACITY_ENGINE = {
  LEGACY: 'legacy',
  V2: 'v2',
} as const;
export type CapacityEngine = (typeof CAPACITY_ENGINE)[keyof typeof CAPACITY_ENGINE];

/**
 * How new plans pick an engine. `scoped` asks Availability's activation registry
 * per community; a closed scope refuses the sale instead of falling back to legacy.
 */
export const CAPACITY_ENGINE_SETTING = {
  ...CAPACITY_ENGINE,
  SCOPED: 'scoped',
} as const;
export type CapacityEngineSetting = (typeof CAPACITY_ENGINE_SETTING)[keyof typeof CAPACITY_ENGINE_SETTING];

/**
 * What happens when money is captured after the checkout hold was released.
 * Only `manualReview` is allowed until the business approves automatic refunds.
 */
export const LATE_PAYMENT_RECOVERY_POLICY = {
  MANUAL_REVIEW: 'manualReview',
  REFUND: 'refund',
} as const;
export type LatePaymentRecoveryPolicy = (typeof LATE_PAYMENT_RECOVERY_POLICY)[keyof typeof LATE_PAYMENT_RECOVERY_POLICY];

export interface CapacityV2Config {
  engine: CapacityEngineSetting;
  stage: string;
  functions: {
    prepare: string;
    getManifest: string;
    hold: string;
    confirm: string;
    release: string;
    getReservation: string;
    listAllocations: string;
    confirmRenewalCycle: string;
    releaseRenewalCycles: string;
    resolveEngine: string;
  };
  invokeTimeoutMs: number;
  /** A hold with less validity than this is not handed to the payment provider. */
  minHoldRemainingSeconds: number;
  /** Pending payment may still capture this long after the hold expires; disposition stays `pending`. */
  paymentPendingGraceSeconds: number;
  latePaymentPolicy: LatePaymentRecoveryPolicy;
  /** Visits written per DynamoDB transaction during materialization. */
  materializationChunkSize: number;
  recoveryBatchSize: number;
}

function int(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function loadCapacityV2Config(source: NodeJS.ProcessEnv = process.env): CapacityV2Config {
  const stage = (source.STAGE ?? source.AWS_STAGE ?? '').trim();
  const rawEngine = (source.CAPACITY_ENGINE ?? CAPACITY_ENGINE.LEGACY).trim();
  if (!(Object.values(CAPACITY_ENGINE_SETTING) as string[]).includes(rawEngine)) {
    throw new Error(`CAPACITY_ENGINE must be ${Object.values(CAPACITY_ENGINE_SETTING).join(', ')}`);
  }
  if (rawEngine === CAPACITY_ENGINE.V2 && isProductionStage(stage)) {
    // Phase 3 inventory is shadow-only: V2 checkout must never sell it in production.
    throw new Error('CAPACITY_ENGINE=v2 is not permitted on production stages');
  }
  const rawPolicy = (source.LATE_PAYMENT_RECOVERY_POLICY ?? LATE_PAYMENT_RECOVERY_POLICY.MANUAL_REVIEW).trim();
  if (rawPolicy !== LATE_PAYMENT_RECOVERY_POLICY.MANUAL_REVIEW && rawPolicy !== LATE_PAYMENT_RECOVERY_POLICY.REFUND) {
    throw new Error('LATE_PAYMENT_RECOVERY_POLICY must be manualReview or refund');
  }
  if (rawPolicy === LATE_PAYMENT_RECOVERY_POLICY.REFUND && source.LATE_PAYMENT_REFUND_APPROVED?.trim() !== 'true') {
    throw new Error('LATE_PAYMENT_RECOVERY_POLICY=refund requires LATE_PAYMENT_REFUND_APPROVED=true (business approval)');
  }
  const fn = (key: string) => (source[key] ?? '').trim();
  return {
    engine: rawEngine as CapacityEngineSetting,
    stage,
    functions: {
      prepare: fn('AVAILABILITY_PREPARE_ALLOCATION_FUNCTION'),
      getManifest: fn('AVAILABILITY_GET_MANIFEST_FUNCTION'),
      hold: fn('AVAILABILITY_HOLD_PLAN_CAPACITY_FUNCTION'),
      confirm: fn('AVAILABILITY_CONFIRM_PLAN_CAPACITY_FUNCTION'),
      release: fn('AVAILABILITY_RELEASE_PLAN_CAPACITY_FUNCTION'),
      getReservation: fn('AVAILABILITY_GET_RESERVATION_FUNCTION'),
      listAllocations: fn('AVAILABILITY_LIST_ALLOCATIONS_FUNCTION'),
      confirmRenewalCycle: fn('AVAILABILITY_CONFIRM_RENEWAL_CYCLE_FUNCTION'),
      releaseRenewalCycles: fn('AVAILABILITY_RELEASE_RENEWAL_CYCLES_FUNCTION'),
      resolveEngine: fn('AVAILABILITY_RESOLVE_CAPACITY_ENGINE_FUNCTION'),
    },
    invokeTimeoutMs: int(source.CAPACITY_INVOKE_TIMEOUT_MS, 25_000, 1_000, 60_000),
    minHoldRemainingSeconds: int(source.CHECKOUT_MIN_HOLD_REMAINING_SECONDS, 300, 60, 3_600),
    paymentPendingGraceSeconds: int(source.PAYMENT_PENDING_GRACE_SECONDS, 1_800, 0, 86_400),
    latePaymentPolicy: rawPolicy,
    materializationChunkSize: int(source.VISIT_MATERIALIZATION_CHUNK_SIZE, 40, 1, 45),
    recoveryBatchSize: int(source.CHECKOUT_RECOVERY_BATCH_SIZE, 25, 1, 100),
  };
}

let cached: CapacityV2Config | undefined;

export function capacityV2Config(): CapacityV2Config {
  cached ??= loadCapacityV2Config();
  return cached;
}

export function resetCapacityV2ConfigForTests(next?: CapacityV2Config): void {
  cached = next;
}

/** Engine a new plan is created with. Never taken from the request. */
export function engineForNewPlans(): CapacityEngineSetting {
  return capacityV2Config().engine;
}

// Fail Lambda initialization on an unsafe engine or refund policy rather than at first checkout.
capacityV2Config();
