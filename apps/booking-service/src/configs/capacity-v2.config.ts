import { RENEWAL_PRICE_POLICY, type RenewalPricePolicy } from '../types/plan-renewal.types';
import { VISIT_GENERATION_STRATEGY, type VisitGenerationStrategy } from '../types/plan-schedule.types';
import { FUNCTION_PREFIX_KEY, isProductionStage, resolveFunctionName } from './env.config';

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
    quote: string;
    getManifest: string;
    hold: string;
    confirm: string;
    release: string;
    getReservation: string;
    listAllocations: string;
    confirmRenewalCycle: string;
    releaseRenewalCycles: string;
    extendRenewalCycles: string;
    resolveEngine: string;
    transferAllocation: string;
    listTransferTargets: string;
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
  /** How long a schedule quote may be used to create a plan. */
  quoteTtlSeconds: number;
  /** Days ahead a customer may start; keep equal to Availability's CAPACITY_MAX_FUTURE_START_DAYS. */
  maxFutureStartDays: number;
  /** Off: renewals cannot be paid and nothing lapses; reserved capacity simply stays reserved. */
  renewalsEnabled: boolean;
  /** Days before a cycle starts that its renewal becomes payable. */
  renewalLeadDays: number;
  /** Days before a switched plan starts that it can be bought. Longer than maxFutureStartDays only works on the legacy engine. */
  planSwitchLeadDays: number;
  /** Days after the cycle starts that an unpaid renewal keeps its capacity. */
  renewalGraceDays: number;
  renewalPricePolicy: RenewalPricePolicy;
  visitGeneration: VisitGenerationConfig;
}

export interface VisitGenerationConfig {
  /** How NEW V2 plans get their visits. Existing plans keep the strategy stored on them. */
  strategy: VisitGenerationStrategy;
  /** Limits `rollingGenerationV2` to these communities. Empty means every community. */
  communities: readonly string[];
  /** Visits exist for [today, today + horizonDays). The six-month capacity horizon belongs to Availability. */
  horizonDays: number;
  /** Days of upcoming work a manager plans with. */
  planningHorizonDays: number;
  /** Partitions of the due-work index. Raise it, never lower it, while plans exist. */
  shards: number;
  /** Plans fall due spread over this many minutes after local midnight. */
  spreadMinutes: number;
  /** Plans handed out per dispatcher run. */
  dispatchLimit: number;
  /** Empty: the dispatcher does a small amount of the work itself (local runs). */
  queueUrl: string;
  leaseSeconds: number;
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
  const pricePolicy = (source.RENEWAL_PRICE_POLICY ?? RENEWAL_PRICE_POLICY.PURCHASED_PRICE).trim();
  if (pricePolicy !== RENEWAL_PRICE_POLICY.PURCHASED_PRICE) {
    throw new Error('RENEWAL_PRICE_POLICY must be purchasedPrice; no other price policy is implemented');
  }
  const rawStrategy = (source.VISIT_GENERATION_STRATEGY ?? VISIT_GENERATION_STRATEGY.LEGACY_PREGENERATED).trim();
  if (!(Object.values(VISIT_GENERATION_STRATEGY) as string[]).includes(rawStrategy)) {
    throw new Error(`VISIT_GENERATION_STRATEGY must be ${Object.values(VISIT_GENERATION_STRATEGY).join(' or ')}`);
  }
  const fn = (key: string, suffix: string) =>
    resolveFunctionName(source, key, FUNCTION_PREFIX_KEY.AVAILABILITY, suffix);
  return {
    engine: rawEngine as CapacityEngineSetting,
    stage,
    functions: {
      prepare: fn('AVAILABILITY_PREPARE_ALLOCATION_FUNCTION', 'prepareCapacityAllocation'),
      quote: fn('AVAILABILITY_QUOTE_ALLOCATION_FUNCTION', 'quoteCapacityAllocation'),
      getManifest: fn('AVAILABILITY_GET_MANIFEST_FUNCTION', 'getCapacityAllocationManifest'),
      hold: fn('AVAILABILITY_HOLD_PLAN_CAPACITY_FUNCTION', 'holdPlanCapacity'),
      confirm: fn('AVAILABILITY_CONFIRM_PLAN_CAPACITY_FUNCTION', 'confirmPlanCapacity'),
      release: fn('AVAILABILITY_RELEASE_PLAN_CAPACITY_FUNCTION', 'releasePlanCapacity'),
      getReservation: fn('AVAILABILITY_GET_RESERVATION_FUNCTION', 'getPlanCapacityReservation'),
      listAllocations: fn('AVAILABILITY_LIST_ALLOCATIONS_FUNCTION', 'getReservationAllocations'),
      confirmRenewalCycle: fn('AVAILABILITY_CONFIRM_RENEWAL_CYCLE_FUNCTION', 'confirmRenewalCycle'),
      releaseRenewalCycles: fn('AVAILABILITY_RELEASE_RENEWAL_CYCLES_FUNCTION', 'releaseRenewalCycles'),
      extendRenewalCycles: fn('AVAILABILITY_EXTEND_RENEWAL_CYCLES_FUNCTION', 'extendRenewalCycles'),
      resolveEngine: fn('AVAILABILITY_RESOLVE_CAPACITY_ENGINE_FUNCTION', 'resolveCapacityEngine'),
      transferAllocation: fn('AVAILABILITY_TRANSFER_ALLOCATION_FUNCTION', 'transferReservationAllocation'),
      listTransferTargets: fn('AVAILABILITY_LIST_TRANSFER_TARGETS_FUNCTION', 'listAllocationTransferTargets'),
    },
    invokeTimeoutMs: int(source.CAPACITY_INVOKE_TIMEOUT_MS, 25_000, 1_000, 60_000),
    minHoldRemainingSeconds: int(source.CHECKOUT_MIN_HOLD_REMAINING_SECONDS, 300, 60, 3_600),
    paymentPendingGraceSeconds: int(source.PAYMENT_PENDING_GRACE_SECONDS, 1_800, 0, 86_400),
    latePaymentPolicy: rawPolicy,
    materializationChunkSize: int(source.VISIT_MATERIALIZATION_CHUNK_SIZE, 40, 1, 45),
    recoveryBatchSize: int(source.CHECKOUT_RECOVERY_BATCH_SIZE, 25, 1, 100),
    quoteTtlSeconds: int(source.PLAN_QUOTE_TTL_SECONDS, 600, 60, 3_600),
    maxFutureStartDays: int(source.CAPACITY_MAX_FUTURE_START_DAYS, 7, 0, 92),
    renewalsEnabled: (source.PLAN_RENEWALS_ENABLED ?? 'true').trim() !== 'false',
    renewalLeadDays: int(source.RENEWAL_LEAD_DAYS, 3, 0, 14),
    planSwitchLeadDays: int(source.PLAN_SWITCH_LEAD_DAYS, 3, 0, 62),
    renewalGraceDays: int(source.RENEWAL_GRACE_DAYS, 3, 0, 14),
    renewalPricePolicy: pricePolicy,
    visitGeneration: {
      strategy: rawStrategy as VisitGenerationStrategy,
      communities: (source.ROLLING_GENERATION_COMMUNITIES ?? '').split(',').map((id) => id.trim()).filter(Boolean),
      horizonDays: int(source.VISIT_GENERATION_HORIZON_DAYS, 30, 1, 92),
      planningHorizonDays: int(source.CREW_PLANNING_HORIZON_DAYS, 14, 1, 31),
      shards: int(source.VISIT_GENERATION_SHARDS, 8, 1, 64),
      spreadMinutes: int(source.VISIT_GENERATION_SPREAD_MINUTES, 240, 0, 1_200),
      dispatchLimit: int(source.VISIT_GENERATION_DISPATCH_LIMIT, 1_000, 1, 5_000),
      queueUrl: (source.VISIT_GENERATION_QUEUE_URL ?? '').trim(),
      leaseSeconds: int(source.VISIT_GENERATION_LEASE_SECONDS, 90, 10, 900),
    },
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
