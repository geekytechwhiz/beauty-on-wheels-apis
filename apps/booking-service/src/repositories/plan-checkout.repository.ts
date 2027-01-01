import { BaseRepository, ConditionalWriteConflictError } from '@api-hub/utils';
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';

import { env } from '../configs/env.config';
import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import type { PlanBillingOutboxItem } from '../domain/plan-billing-events';
import type { CustomerPlanRecord, PlanPaymentDdbItem, PlanPaymentRecord } from '../types/customer-plan.types';
import type { PackageVisitRecord } from '../types/package-visit.types';
import {
  MATERIALIZATION_STATUS,
  RECOVERABLE_CHECKOUT_STATES,
  type CustomerPlanActivationOutboxRecord,
  type PaymentExceptionRecord,
  type PaymentWebhookReceiptRecord,
  type ProviderPaymentClaimRecord,
  type VisitMaterializationJobRecord,
} from '../types/plan-checkout.types';
import type { PlanRenewalHorizonRecord, PlanRenewalRecord } from '../types/plan-renewal.types';
import {
  buildInitializedAssignmentHistory,
  toAssignmentHistoryItem,
  toPlanItemForCheckout,
  toVisitItemForCheckout,
} from './customer-plans.repository';

type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

const CHECKOUT_DUE_PK = 'CHECKOUT_DUE';
const RENEWAL_DUE_PK = 'RENEWAL_DUE';
const HORIZON_SK = 'RENEWAL_HORIZON';

/**
 * V2 checkout persistence (same booking table).
 *
 *   checkout attempt   PK CUSTOMER_PLAN#{planId}  SK PAYMENT#{paymentId}   (the plan payment row)
 *   attempt pointer    PK CHECKOUT_ATTEMPT#{paymentId}  SK POINTER
 *                      GSI2 CHECKOUT_DUE / {dueAt}#{planId}#{paymentId}   sparse, recoverable states only
 *   order pointer      PK PROVIDER_ORDER#{provider}#{orderId}  SK POINTER
 *   payment claim      PK PROVIDER_PAYMENT#{provider}#{providerPaymentId}  SK CLAIM
 *   webhook receipt    PK PAYMENT_WEBHOOK#{provider}#{eventId}  SK RECEIPT
 *   payment exception  PK CUSTOMER_PLAN#{planId}  SK PAYMENT_EXCEPTION#{exceptionId}
 *                      GSI2 PAYMENT_EXCEPTION#{status} / {createdAt}#{exceptionId}
 *   materialization    PK CUSTOMER_PLAN#{planId}  SK MATERIALIZATION#{manifestId}
 *   activation outbox  PK CUSTOMER_PLAN#{planId}  SK OUTBOX#PLAN_ACTIVATED
 *   renewal            PK CUSTOMER_PLAN#{planId}  SK RENEWAL#{cycle:04d}
 *   renewal horizon    PK CUSTOMER_PLAN#{planId}  SK RENEWAL_HORIZON
 *                      GSI2 RENEWAL_DUE / {nextActionAt}#{planId}#{cycle|horizon}   sparse, pending work only
 *
 * GSI2 partitions are disjoint from PLAN_LIST and VISIT#{visitId}.
 */
export class PlanCheckoutRepository extends BaseRepository {
  getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  /**
   * Writes the attempt and its idempotency pointer, and claims the plan's single
   * active-attempt slot. `supersedes` is a terminal attempt the caller observed.
   */
  async createAttempt(input: {
    plan: CustomerPlanRecord;
    attempt: PlanPaymentRecord;
    supersedes?: string;
  }): Promise<void> {
    const { plan, attempt } = input;
    await this.transactWrite({
      TransactItems: [
        ...this.newAttemptPuts(attempt),
        {
          Update: {
            TableName: this.getTableName(),
            Key: { PK: `CUSTOMER_PLAN#${plan.planId}`, SK: `PLAN#${plan.planId}` },
            UpdateExpression: 'SET activeCheckoutAttemptId = :attempt, version = :next, updatedAt = :now',
            ConditionExpression: input.supersedes
              ? 'version = :version AND #status = :pending AND activeCheckoutAttemptId = :previous'
              : 'version = :version AND #status = :pending AND attribute_not_exists(activeCheckoutAttemptId)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':attempt': attempt.paymentId,
              ':version': plan.version,
              ':next': plan.version + 1,
              ':now': attempt.createdAt,
              ':pending': 'PENDING_PAYMENT',
              ...(input.supersedes ? { ':previous': input.supersedes } : {}),
            },
          },
        },
      ],
    });
  }

  private newAttemptPuts(attempt: PlanPaymentRecord): TransactItem[] {
    return [
      {
        Put: {
          TableName: this.getTableName(),
          Item: toAttemptItem(attempt),
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
      {
        Put: {
          TableName: this.getTableName(),
          Item: {
            PK: `PLAN_PAYMENT_IDEMPOTENCY#${attempt.customerId}#${attempt.planId}#${attempt.idempotencyKey}`,
            SK: 'PLAN_PAYMENT_IDEMPOTENCY',
            paymentId: attempt.paymentId,
            planId: attempt.planId,
            customerId: attempt.customerId,
            entityType: 'CustomerPlanPaymentIdempotency',
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
      {
        Put: {
          TableName: this.getTableName(),
          Item: {
            PK: `CHECKOUT_ATTEMPT#${attempt.paymentId}`,
            SK: 'POINTER',
            entityType: 'CheckoutAttemptPointer',
            planId: attempt.planId,
            paymentId: attempt.paymentId,
          },
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
    ];
  }

  /** A renewal payment: the renewal row, not the plan, holds the single live attempt. */
  async createRenewalAttempt(attempt: PlanPaymentRecord, renewal: PlanRenewalRecord, expectedVersion: number): Promise<void> {
    await this.transactWrite({ TransactItems: [...this.newAttemptPuts(attempt), this.renewalPut(renewal, expectedVersion)] });
  }

  // --- Renewals --------------------------------------------------------------

  renewalPut(record: PlanRenewalRecord, expectedVersion: number | null): TransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          ...record,
          ...renewalKey(record.planId, record.billingCycle),
          entityType: 'PlanRenewal',
          ...(record.nextActionAt
            ? { GSI2PK: RENEWAL_DUE_PK, GSI2SK: `${record.nextActionAt}#${record.planId}#${record.billingCycle}` }
            : {}),
        },
        ...(expectedVersion === null
          ? { ConditionExpression: 'attribute_not_exists(PK)' }
          : { ConditionExpression: 'version = :expected', ExpressionAttributeValues: { ':expected': expectedVersion } }),
      },
    };
  }

  billingOutboxPut(item: PlanBillingOutboxItem): TransactItem {
    return { Put: { TableName: this.getTableName(), Item: item, ConditionExpression: 'attribute_not_exists(PK)' } };
  }

  async saveRenewal(record: PlanRenewalRecord, expectedVersion: number | null, extra: TransactItem[] = []): Promise<PlanRenewalRecord> {
    await this.transactWrite({ TransactItems: [this.renewalPut(record, expectedVersion), ...extra] });
    return record;
  }

  async getRenewal(planId: string, billingCycle: number): Promise<PlanRenewalRecord | null> {
    const item = await this.get<PlanRenewalRecord & Record<string, unknown>>(this.getTableName(), renewalKey(planId, billingCycle), { consistent: true });
    return item ? withoutKeys<PlanRenewalRecord>(item) : null;
  }

  /** Renewal work whose time has come, oldest first. No cycle means horizon work. */
  async listDueRenewals(nowIso: string, limit: number): Promise<Array<{ planId: string; billingCycle?: number }>> {
    const page = await this.queryPage<{ planId: string; billingCycle?: number }>({
      TableName: this.getTableName(),
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK <= :upTo',
      ExpressionAttributeValues: { ':pk': RENEWAL_DUE_PK, ':upTo': `${nowIso}#\uffff` },
      ScanIndexForward: true,
      Limit: limit,
    });
    return page.items.map(({ planId, billingCycle }) => ({ planId, ...(billingCycle ? { billingCycle } : {}) }));
  }

  /** Asking again always wins; finishing or deferring needs the token that was read. */
  horizonPut(record: PlanRenewalHorizonRecord, expectedToken?: string): TransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          ...record,
          PK: `CUSTOMER_PLAN#${record.planId}`,
          SK: HORIZON_SK,
          entityType: 'PlanRenewalHorizon',
          GSI2PK: RENEWAL_DUE_PK,
          GSI2SK: `${record.nextActionAt}#${record.planId}#horizon`,
        },
        ...(expectedToken
          ? {
              ConditionExpression: '#token = :expected',
              ExpressionAttributeNames: { '#token': 'token' },
              ExpressionAttributeValues: { ':expected': expectedToken },
            }
          : {}),
      },
    };
  }

  async getHorizon(planId: string): Promise<PlanRenewalHorizonRecord | null> {
    const item = await this.get<PlanRenewalHorizonRecord & Record<string, unknown>>(
      this.getTableName(),
      { PK: `CUSTOMER_PLAN#${planId}`, SK: HORIZON_SK },
      { consistent: true },
    );
    return item ? withoutKeys<PlanRenewalHorizonRecord>(item) : null;
  }

  /** Replaces the horizon work it read, or removes it when there is nothing left to do. */
  async finishHorizon(current: PlanRenewalHorizonRecord, next: PlanRenewalHorizonRecord | null): Promise<void> {
    await this.transactWrite({
      TransactItems: [
        next
          ? this.horizonPut(next, current.token)
          : {
              Delete: {
                TableName: this.getTableName(),
                Key: { PK: `CUSTOMER_PLAN#${current.planId}`, SK: HORIZON_SK },
                ConditionExpression: '#token = :expected',
                ExpressionAttributeNames: { '#token': 'token' },
                ExpressionAttributeValues: { ':expected': current.token },
              },
            },
      ],
    });
  }

  async getAttempt(planId: string, paymentId: string): Promise<PlanPaymentRecord | null> {
    const item = await this.get<PlanPaymentDdbItem>(
      this.getTableName(),
      { PK: `CUSTOMER_PLAN#${planId}`, SK: `PAYMENT#${paymentId}` },
      { consistent: true },
    );
    return item ? fromAttemptItem(item) : null;
  }

  /** Resolves an attempt from its id alone (Availability's disposition query). */
  async findAttemptById(paymentId: string): Promise<PlanPaymentRecord | null> {
    const pointer = await this.get<{ planId: string }>(this.getTableName(), { PK: `CHECKOUT_ATTEMPT#${paymentId}`, SK: 'POINTER' });
    return pointer ? this.getAttempt(pointer.planId, paymentId) : null;
  }

  /** Optimistic transition. Throws ConditionalWriteConflictError when another writer moved first. */
  async saveAttempt(next: PlanPaymentRecord, expectedVersion: number, extra: TransactItem[] = []): Promise<PlanPaymentRecord> {
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toAttemptItem(next),
            ConditionExpression: 'version = :expected',
            ExpressionAttributeValues: { ':expected': expectedVersion },
          },
        },
        ...extra,
      ],
    });
    return next;
  }

  /** Recovery queue: attempts whose due time has passed, oldest first. */
  async listDueAttempts(nowIso: string, limit: number): Promise<Array<{ planId: string; paymentId: string }>> {
    const page = await this.queryPage<PlanPaymentDdbItem>({
      TableName: this.getTableName(),
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK <= :upTo',
      ExpressionAttributeValues: { ':pk': CHECKOUT_DUE_PK, ':upTo': `${nowIso}#\uffff` },
      ScanIndexForward: true,
      Limit: limit,
    });
    return page.items.map((item) => ({ planId: item.planId, paymentId: item.paymentId }));
  }

  orderPointerPut(provider: string, orderId: string, planId: string, paymentId: string): TransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          PK: `PROVIDER_ORDER#${provider}#${orderId}`,
          SK: 'POINTER',
          entityType: 'ProviderOrderPointer',
          provider,
          providerOrderId: orderId,
          planId,
          paymentId,
        },
        ConditionExpression: 'attribute_not_exists(PK) OR paymentId = :paymentId',
        ExpressionAttributeValues: { ':paymentId': paymentId },
      },
    };
  }

  async findAttemptByOrder(provider: string, orderId: string): Promise<{ planId: string; paymentId: string; legacy?: true } | null> {
    const item = await this.get<{ planId: string; paymentId: string; capacityEngine?: string }>(this.getTableName(), {
      PK: `PROVIDER_ORDER#${provider}#${orderId}`,
      SK: 'POINTER',
    });
    if (!item) return null;
    // Only legacy plan payments store their engine on the pointer.
    const legacy = item.capacityEngine === CAPACITY_ENGINE.LEGACY;
    return { planId: item.planId, paymentId: item.paymentId, ...(legacy ? { legacy } : {}) };
  }

  claimProviderPaymentPut(claim: ProviderPaymentClaimRecord): TransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: {
          PK: `PROVIDER_PAYMENT#${claim.provider}#${claim.providerPaymentId}`,
          SK: 'CLAIM',
          entityType: 'ProviderPaymentClaim',
          ...claim,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    };
  }

  async getProviderPaymentClaim(provider: string, providerPaymentId: string): Promise<ProviderPaymentClaimRecord | null> {
    const item = await this.get<ProviderPaymentClaimRecord & { PK: string; SK: string; entityType: string }>(
      this.getTableName(),
      { PK: `PROVIDER_PAYMENT#${provider}#${providerPaymentId}`, SK: 'CLAIM' },
      { consistent: true },
    );
    if (!item) return null;
    const { PK: _pk, SK: _sk, entityType: _type, ...claim } = item;
    return claim;
  }

  /** False when this webhook event was already recorded (duplicate delivery). */
  async recordWebhookReceipt(receipt: PaymentWebhookReceiptRecord): Promise<boolean> {
    try {
      await this.put(
        this.getTableName(),
        {
          PK: `PAYMENT_WEBHOOK#${receipt.provider}#${receipt.eventId}`,
          SK: 'RECEIPT',
          entityType: 'PaymentWebhookReceipt',
          ...receipt,
          // Receipts only deduplicate redeliveries; they never gate capacity or money.
          expiresAt: Math.floor(Date.parse(receipt.receivedAt) / 1000) + 30 * 24 * 60 * 60,
        },
        'attribute_not_exists(PK)',
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  /** Lets a webhook be redelivered after processing failed. */
  async deleteWebhookReceipt(provider: string, eventId: string): Promise<void> {
    await this.delete(this.getTableName(), { PK: `PAYMENT_WEBHOOK#${provider}#${eventId}`, SK: 'RECEIPT' });
  }

  exceptionPut(record: PaymentExceptionRecord): TransactItem {
    return {
      Put: {
        TableName: this.getTableName(),
        Item: toExceptionItem(record),
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    };
  }

  /** Idempotent on exceptionId: a replay returns false instead of opening a second exception. */
  async openException(record: PaymentExceptionRecord): Promise<boolean> {
    try {
      await this.transactWrite({ TransactItems: [this.exceptionPut(record)] });
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  async getException(planId: string, exceptionId: string): Promise<PaymentExceptionRecord | null> {
    const item = await this.get<PaymentExceptionRecord & Record<string, unknown>>(
      this.getTableName(),
      { PK: `CUSTOMER_PLAN#${planId}`, SK: `PAYMENT_EXCEPTION#${exceptionId}` },
      { consistent: true },
    );
    return item ? fromExceptionItem(item) : null;
  }

  async saveException(next: PaymentExceptionRecord, expectedVersion: number): Promise<void> {
    await this.transactWrite({
      TransactItems: [{
        Put: {
          TableName: this.getTableName(),
          Item: toExceptionItem(next),
          ConditionExpression: 'version = :expected',
          ExpressionAttributeValues: { ':expected': expectedVersion },
        },
      }],
    });
  }

  async listExceptions(status: string, limit: number): Promise<PaymentExceptionRecord[]> {
    const page = await this.queryPage<PaymentExceptionRecord & Record<string, unknown>>({
      TableName: this.getTableName(),
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: { ':pk': `PAYMENT_EXCEPTION#${status}` },
      ScanIndexForward: true,
      Limit: limit,
    });
    return page.items.map(fromExceptionItem);
  }

  // --- Materialization ----------------------------------------------------

  async getMaterializationJob(planId: string, manifestId: string): Promise<VisitMaterializationJobRecord | null> {
    const item = await this.get<VisitMaterializationJobRecord & Record<string, unknown>>(
      this.getTableName(),
      { PK: `CUSTOMER_PLAN#${planId}`, SK: `MATERIALIZATION#${manifestId}` },
      { consistent: true },
    );
    if (!item) return null;
    const { PK: _pk, SK: _sk, entityType: _type, ...job } = item;
    return job as VisitMaterializationJobRecord;
  }

  async putMaterializationJob(job: VisitMaterializationJobRecord): Promise<void> {
    await this.put(this.getTableName(), {
      PK: `CUSTOMER_PLAN#${job.planId}`,
      SK: `MATERIALIZATION#${job.manifestId}`,
      entityType: 'VisitMaterializationJob',
      ...job,
    });
  }

  /** Visit IDs already on the plan (bounded: one plan partition, strongly consistent). */
  async listPlanVisitIds(planId: string): Promise<Set<string>> {
    const items = await this.queryAll<{ visitId: string }>({
      TableName: this.getTableName(),
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: { ':pk': `CUSTOMER_PLAN#${planId}`, ':prefix': 'VISIT#' },
      ProjectionExpression: 'visitId',
    });
    return new Set(items.map((item) => item.visitId));
  }

  /**
   * Writes visits plus INITIALIZED history. Each item is conditioned on absence,
   * so a concurrent materializer makes the chunk fail and the caller re-lists.
   */
  async putVisitChunk(visits: PackageVisitRecord[]): Promise<void> {
    if (visits.length === 0) return;
    await this.transactWrite({
      TransactItems: visits.flatMap((visit) => [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toVisitItemForCheckout(visit),
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: toAssignmentHistoryItem(buildInitializedAssignmentHistory(visit)),
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
      ]),
    });
  }

  /**
   * Activation commit: plan becomes paid only if it is still the plan this attempt
   * holds, the attempt is unchanged, and the outbox row is new.
   */
  async activate(input: {
    plan: CustomerPlanRecord;
    expectedPlanVersion: number;
    attempt: PlanPaymentRecord;
    expectedAttemptVersion: number;
    job: VisitMaterializationJobRecord;
    outbox: CustomerPlanActivationOutboxRecord;
    /** First renewal of an auto-renewing plan, created with the plan so it can never be missing. */
    renewal?: PlanRenewalRecord;
    /** Recurring schedule of a plan on the rolling calendar. */
    schedule?: TransactItem[];
  }): Promise<void> {
    await this.transactWrite({
      TransactItems: [
        ...(input.schedule ?? []),
        ...(input.renewal ? [this.renewalPut(input.renewal, null)] : []),
        {
          Put: {
            TableName: this.getTableName(),
            Item: toPlanItemForCheckout(input.plan),
            ConditionExpression: 'version = :expected AND #status = :pending AND activeCheckoutAttemptId = :attempt',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':expected': input.expectedPlanVersion,
              ':pending': 'PENDING_PAYMENT',
              ':attempt': input.attempt.paymentId,
            },
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: toAttemptItem(input.attempt),
            ConditionExpression: 'version = :expected',
            ExpressionAttributeValues: { ':expected': input.expectedAttemptVersion },
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: {
              PK: `CUSTOMER_PLAN#${input.job.planId}`,
              SK: `MATERIALIZATION#${input.job.manifestId}`,
              entityType: 'VisitMaterializationJob',
              ...input.job,
              status: MATERIALIZATION_STATUS.COMPLETED,
            },
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: {
              PK: `CUSTOMER_PLAN#${input.plan.planId}`,
              SK: 'OUTBOX#PLAN_ACTIVATED',
              GSI1PK: 'OUTBOX#PLAN_ACTIVATED',
              GSI1SK: input.outbox.payload.activatedAt,
              ...input.outbox,
              createdAt: input.outbox.payload.activatedAt,
              expiresAt: Math.floor(Date.parse(input.outbox.payload.activatedAt) / 1000) + 30 * 24 * 60 * 60,
            },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
      ],
    });
  }

  /** Writes a renewal-cycle entitlement flip for the given visits in one transaction. */
  async saveVisitsWithPlan(input: {
    visits: Array<{ next: PackageVisitRecord; expectedVersion: number }>;
    plan?: { next: CustomerPlanRecord; expectedVersion: number };
  }): Promise<void> {
    const items: TransactItem[] = input.visits.map(({ next, expectedVersion }) => ({
      Put: {
        TableName: this.getTableName(),
        Item: toVisitItemForCheckout(next),
        ConditionExpression: 'version = :expected',
        ExpressionAttributeValues: { ':expected': expectedVersion },
      },
    }));
    if (input.plan) {
      items.push({
        Put: {
          TableName: this.getTableName(),
          Item: toPlanItemForCheckout(input.plan.next),
          ConditionExpression: 'version = :expected',
          ExpressionAttributeValues: { ':expected': input.plan.expectedVersion },
        },
      });
    }
    if (items.length > 0) await this.transactWrite({ TransactItems: items });
  }
}

function renewalKey(planId: string, billingCycle: number) {
  return { PK: `CUSTOMER_PLAN#${planId}`, SK: `RENEWAL#${String(billingCycle).padStart(4, '0')}` };
}

function withoutKeys<T>(item: Record<string, unknown>): T {
  const { PK: _pk, SK: _sk, GSI2PK: _a, GSI2SK: _b, entityType: _e, ...record } = item;
  return record as T;
}

export function toAttemptItem(record: PlanPaymentRecord): PlanPaymentDdbItem {
  const due = record.checkoutDueAt && record.checkoutState && RECOVERABLE_CHECKOUT_STATES.has(record.checkoutState);
  return {
    PK: `CUSTOMER_PLAN#${record.planId}`,
    SK: `PAYMENT#${record.paymentId}`,
    GSI1PK: `CUSTOMER#${record.customerId}`,
    GSI1SK: `PLAN_PAYMENT#${record.createdAt}#${record.paymentId}`,
    ...(due ? { GSI2PK: CHECKOUT_DUE_PK, GSI2SK: `${record.checkoutDueAt}#${record.planId}#${record.paymentId}` } : {}),
    entityType: 'CustomerPlanPayment',
    ...record,
  };
}

function fromAttemptItem(item: PlanPaymentDdbItem): PlanPaymentRecord {
  const { PK: _pk, SK: _sk, GSI1PK: _a, GSI1SK: _b, GSI2PK: _c, GSI2SK: _d, entityType: _e, ...record } = item;
  return record;
}

function toExceptionItem(record: PaymentExceptionRecord) {
  return {
    PK: `CUSTOMER_PLAN#${record.planId}`,
    SK: `PAYMENT_EXCEPTION#${record.exceptionId}`,
    GSI2PK: `PAYMENT_EXCEPTION#${record.status}`,
    GSI2SK: `${record.createdAt}#${record.exceptionId}`,
    entityType: 'PaymentException',
    ...record,
  };
}

function fromExceptionItem(item: PaymentExceptionRecord & Record<string, unknown>): PaymentExceptionRecord {
  const { PK: _pk, SK: _sk, GSI2PK: _a, GSI2SK: _b, entityType: _e, ...record } = item;
  return record as PaymentExceptionRecord;
}

let repository: PlanCheckoutRepository | undefined;

export function getPlanCheckoutRepository(): PlanCheckoutRepository {
  repository ??= new PlanCheckoutRepository();
  return repository;
}
