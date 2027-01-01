import { BaseRepository, ConditionalWriteConflictError } from '@api-hub/utils';
import { QueryCommandInput } from '@aws-sdk/lib-dynamodb';

import { env } from '../configs/env.config';
import { CAPACITY_ENGINE } from '../configs/capacity-v2.config';
import type { PlanActivationOutboxItem, PlanBillingOutboxItem } from '../domain/plan-billing-events';
import type { PackageVisitOutboxItem } from '../domain/visit-events';
import {
  CustomerPlanDdbItem,
  CustomerPlanIdempotencyItem,
  CustomerPlanRecord,
  PlanPaymentDdbItem,
  PlanPaymentIdempotencyItem,
  PlanPaymentRecord,
} from '../types/customer-plan.types';
import type { PlanQuoteDdbItem, PlanQuoteRecord } from '../types/plan-quote.types';
import { addCalendarDays } from '../domain/vendor-package-visits';
import { currentAssignmentSnapshot, visitCoversDate, visitIndexDate } from '../domain/package-visit';
import {
  PackageVisitAssignmentHistoryDdbItem,
  PackageVisitAssignmentHistoryRecord,
  PackageVisitDdbItem,
  PackageVisitRecord,
} from '../types/package-visit.types';

/** Max inclusive commitment window days (manager bulk schedule). */
export const MAX_RANGE_SCHEDULE_DAYS = 7;

/**
 * Key layout (shared booking table):
 *   plan            PK CUSTOMER_PLAN#{planId}  SK PLAN#{planId}
 *                   GSI1 CUSTOMER#{customerId} / PLAN#{createdAt}#{planId}
 *                   GSI2 PLAN_LIST / PLAN#{createdAt}#{planId}  (sparse admin global list)
 *   plan payment    PK CUSTOMER_PLAN#{planId}  SK PAYMENT#{paymentId}    GSI1 CUSTOMER#{customerId} / PLAN_PAYMENT#{createdAt}#{paymentId}
 *   package visit   PK CUSTOMER_PLAN#{planId}  SK VISIT#{ordinal:03d}#{visitId}
 *                   GSI1 VENDOR#{vendorId} / VISIT#{date|UNSCHEDULED}#{startTime|0000}#{visitId}
 *                   GSI2 VISIT#{visitId} / META  (visit lookup only — not vendor work)
 *                   GSI3 (scheduled only) VENDOR#{vendorId}#DATE#{date} / VISIT#{startTime}#{visitId}
 *                     serviceDate → primary index date when present; else range start / schedule.date
 *                     listVendorVisitsForDate also overlaps GSI1 lookback for range coverage
 *   assignment hist PK VISIT#{visitId}  SK ASSIGNMENT_HISTORY#{eventId}
 *                   (base-table query by visitId; no new GSI)
 *   plan quote      PK PLAN_QUOTE#{quoteId}  SK PLAN_QUOTE  (expiresAt = epoch-seconds cleanup; validUntil decides use)
 *   switch notice   PK CUSTOMER_PLAN#{planId}  SK SWITCH_NOTICE#{requestedAt}
 *                   GSI2 SWITCH_NOTICE_DUE / {nextActionAt}#{planId}   deleted once the customer was told
 *   plan idempotency  PK PLAN_IDEMPOTENCY#{customerId}#{key}  SK PLAN_IDEMPOTENCY
 * The customer GSI1 prefix `PLAN#` never collides with the `BOOKING#` and
 * `PAYMENT#` prefixes already used on `CUSTOMER#{customerId}`.
 * Admin PLAN_LIST on GSI2 is disjoint from VISIT# / PAYMENT_PROVIDER# / ISSUE# partitions.
 */
export class CustomerPlansRepository extends BaseRepository {
  getTableName() {
    return env.DYNAMODB_TABLE_NAME;
  }

  async getPlan(planId: string, options: { consistent?: boolean } = {}): Promise<CustomerPlanRecord | null> {
    const item = options.consistent
      ? await this.get<CustomerPlanDdbItem>(this.getTableName(), planKey(planId), { consistent: true })
      : await this.get<CustomerPlanDdbItem>(this.getTableName(), planKey(planId));
    return item ? toPlanRecord(item) : null;
  }

  async getIdempotency(customerId: string, idempotencyKey: string): Promise<CustomerPlanIdempotencyItem | null> {
    return this.get<CustomerPlanIdempotencyItem>(this.getTableName(), {
      PK: `PLAN_IDEMPOTENCY#${customerId}#${idempotencyKey}`,
      SK: 'PLAN_IDEMPOTENCY',
    });
  }

  /** Access pattern: customer plans via GSI1 (GSI1PK = CUSTOMER#id, GSI1SK begins_with PLAN#). */
  async listCustomerPlans(customerId: string): Promise<CustomerPlanRecord[]> {
    const params: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :gsi1pk AND begins_with(GSI1SK, :prefix)',
      ExpressionAttributeValues: {
        ':gsi1pk': `CUSTOMER#${customerId}`,
        ':prefix': 'PLAN#',
      },
      ScanIndexForward: false,
    };
    const items = await this.queryAll<CustomerPlanDdbItem>(params);
    return items.map(toPlanRecord);
  }

  /**
   * Access pattern: admin global plan list via sparse GSI2
   * (GSI2PK = PLAN_LIST, GSI2SK begins_with PLAN#). Newest first.
   */
  async listAllPlansPage(input: {
    limit: number;
    exclusiveStartKey?: Record<string, unknown>;
  }): Promise<{
    items: Array<{ record: CustomerPlanRecord; resumeKey: Record<string, unknown> }>;
    lastEvaluatedKey?: Record<string, unknown>;
  }> {
    const params: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': 'PLAN_LIST',
        ':prefix': 'PLAN#',
      },
      ScanIndexForward: false,
      Limit: input.limit,
      ...(input.exclusiveStartKey ? { ExclusiveStartKey: input.exclusiveStartKey } : {}),
    };
    const page = await this.queryPage<CustomerPlanDdbItem>(params);
    return {
      items: page.items.map((item) => ({
        record: toPlanRecord(item),
        resumeKey: planListResumeKey(item),
      })),
      ...(page.lastEvaluatedKey ? { lastEvaluatedKey: page.lastEvaluatedKey } : {}),
    };
  }

  async getQuote(quoteId: string): Promise<PlanQuoteRecord | null> {
    const item = await this.get<PlanQuoteDdbItem>(this.getTableName(), quoteKey(quoteId));
    if (!item) return null;
    const { PK: _pk, SK: _sk, entityType: _type, expiresAt: _ttl, ...record } = item;
    return record;
  }

  async createQuote(record: PlanQuoteRecord): Promise<void> {
    const item: PlanQuoteDdbItem = {
      ...quoteKey(record.quoteId),
      ...record,
      entityType: 'CustomerPlanQuote',
      expiresAt: Math.floor(Date.parse(record.validUntil) / 1000) + QUOTE_CLEANUP_SECONDS,
    };
    await this.transactWrite({
      TransactItems: [{ Put: { TableName: this.getTableName(), Item: item, ConditionExpression: 'attribute_not_exists(PK)' } }],
    });
  }

  /** With a quoteId the quote is consumed in the same transaction, so it can back one plan only. */
  /** `replaces` links the plan being switched away from in the same write, so a switch never gets two new plans. */
  async createPlan(
    record: CustomerPlanRecord,
    requestHash: string,
    idempotencyKey: string,
    replaces?: { next: CustomerPlanRecord; expectedVersion: number },
  ): Promise<CustomerPlanRecord> {
    const idempotency: CustomerPlanIdempotencyItem = {
      PK: `PLAN_IDEMPOTENCY#${record.customerId}#${idempotencyKey}`,
      SK: 'PLAN_IDEMPOTENCY',
      planId: record.planId,
      customerId: record.customerId,
      requestHash,
      entityType: 'CustomerPlanIdempotency',
    };
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toPlanItem(record),
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: idempotency,
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        ...(replaces
          ? [{
              Put: {
                TableName: this.getTableName(),
                Item: toPlanItem(replaces.next),
                ConditionExpression: 'version = :expectedVersion',
                ExpressionAttributeValues: { ':expectedVersion': replaces.expectedVersion },
              },
            }]
          : []),
        ...(record.quoteId
          ? [{
              Update: {
                TableName: this.getTableName(),
                Key: quoteKey(record.quoteId),
                UpdateExpression: 'SET planId = :planId',
                ConditionExpression: 'attribute_exists(PK) AND customerId = :customerId AND attribute_not_exists(planId)',
                ExpressionAttributeValues: { ':planId': record.planId, ':customerId': record.customerId },
              },
            }]
          : []),
      ],
    });
    return record;
  }

  /**
   * Optimistic write: fails with ConditionalWriteConflictError when another writer bumped the version.
   * `outbox` commits with the plan, so an event exists exactly when the change does.
   */
  async savePlan(next: CustomerPlanRecord, expectedVersion: number, ...outbox: Array<PlanActivationOutboxItem | SwitchNoticeItem>): Promise<CustomerPlanRecord> {
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toPlanItem(next),
            ConditionExpression: 'version = :expectedVersion',
            ExpressionAttributeValues: { ':expectedVersion': expectedVersion },
          },
        },
        ...outbox.map((Item) => ({
          Put: { TableName: this.getTableName(), Item, ConditionExpression: 'attribute_not_exists(PK)' },
        })),
      ],
    });
    return next;
  }

  // --- Switch notices ----------------------------------------------------

  /** Switches whose customer may have to be told that the new plan can be paid, oldest first. */
  async listDueSwitchNotices(nowIso: string, limit: number): Promise<SwitchNotice[]> {
    const page = await this.queryPage<SwitchNoticeItem>({
      TableName: this.getTableName(),
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK <= :upTo',
      ExpressionAttributeValues: { ':pk': SWITCH_NOTICE_DUE_PK, ':upTo': `${nowIso}#\uffff` },
      ScanIndexForward: true,
      Limit: limit,
    });
    return page.items.map(({ planId, requestedAt, nextActionAt }) => ({ planId, requestedAt, nextActionAt }));
  }

  async deferSwitchNotice(notice: SwitchNotice): Promise<void> {
    await this.put(this.getTableName(), switchNoticeItem(notice));
  }

  /** Ends the notice. With an outbox row the event commits with it, so the customer is told once. */
  async closeSwitchNotice(notice: SwitchNotice, outbox?: PlanBillingOutboxItem): Promise<void> {
    const { PK, SK } = switchNoticeItem(notice);
    await this.transactWrite({
      TransactItems: [
        { Delete: { TableName: this.getTableName(), Key: { PK, SK }, ConditionExpression: 'attribute_exists(PK)' } },
        ...(outbox ? [{ Put: { TableName: this.getTableName(), Item: outbox, ConditionExpression: 'attribute_not_exists(PK)' } }] : []),
      ],
    });
  }

  // --- Plan payments -----------------------------------------------------

  async getPayment(planId: string, paymentId: string): Promise<PlanPaymentRecord | null> {
    const item = await this.get<PlanPaymentDdbItem>(this.getTableName(), paymentKey(planId, paymentId));
    return item ? toPaymentRecord(item) : null;
  }

  /** Payment attempts are colocated with the plan, so this is a bounded strongly-consistent read. */
  async listPayments(planId: string): Promise<PlanPaymentRecord[]> {
    const items = await this.queryAll<PlanPaymentDdbItem>({
      TableName: this.getTableName(),
      ConsistentRead: true,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': `CUSTOMER_PLAN#${planId}`,
        ':prefix': 'PAYMENT#',
      },
      ScanIndexForward: false,
    });
    return items.map(toPaymentRecord);
  }

  async getIdempotentPayment(customerId: string, planId: string, idempotencyKey: string): Promise<PlanPaymentRecord | null> {
    const pointer = await this.get<PlanPaymentIdempotencyItem>(this.getTableName(), {
      PK: `PLAN_PAYMENT_IDEMPOTENCY#${customerId}#${planId}#${idempotencyKey}`,
      SK: 'PLAN_PAYMENT_IDEMPOTENCY',
    });
    return pointer ? this.getPayment(planId, pointer.paymentId) : null;
  }

  async createPayment(record: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    const idempotency: PlanPaymentIdempotencyItem = {
      PK: `PLAN_PAYMENT_IDEMPOTENCY#${record.customerId}#${record.planId}#${record.idempotencyKey}`,
      SK: 'PLAN_PAYMENT_IDEMPOTENCY',
      paymentId: record.paymentId,
      planId: record.planId,
      customerId: record.customerId,
      entityType: 'CustomerPlanPaymentIdempotency',
    };
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toPaymentItem(record),
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: idempotency,
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        // Lets a Razorpay event find this payment by its order. Read by PlanCheckoutRepository.findAttemptByOrder.
        ...(record.providerOrderId ? [{
          Put: {
            TableName: this.getTableName(),
            Item: {
              PK: `PROVIDER_ORDER#${record.provider}#${record.providerOrderId}`,
              SK: 'POINTER',
              entityType: 'ProviderOrderPointer',
              provider: record.provider,
              providerOrderId: record.providerOrderId,
              planId: record.planId,
              paymentId: record.paymentId,
              capacityEngine: CAPACITY_ENGINE.LEGACY,
            },
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        }] : []),
      ],
    });
    return record;
  }

  /**
   * One caller at a time may activate the plan for a payment: the app's confirmation and the
   * Razorpay event arrive together, and both would create visits. False when another caller holds it
   * or the payment is no longer pending. Saving the payment drops the lease.
   */
  async claimPaymentActivation(planId: string, paymentId: string, nowMs: number, leaseMs: number): Promise<boolean> {
    try {
      await this.update({
        TableName: this.getTableName(),
        Key: paymentKey(planId, paymentId),
        UpdateExpression: 'SET activationLeaseUntil = :until',
        ConditionExpression: '#status = :pending AND (attribute_not_exists(activationLeaseUntil) OR activationLeaseUntil < :now)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':pending': 'PENDING', ':until': nowMs + leaseMs, ':now': nowMs },
      });
      return true;
    } catch (error) {
      if ((error as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  /** Lets the next caller try at once after a failed activation. */
  async releasePaymentActivation(planId: string, paymentId: string): Promise<void> {
    await this.update({
      TableName: this.getTableName(),
      Key: paymentKey(planId, paymentId),
      UpdateExpression: 'REMOVE activationLeaseUntil',
      ConditionExpression: 'attribute_exists(PK)',
    });
  }

  /**
   * Announces a refused try without ending the payment, which the customer can still complete.
   * Written once per payment. False when it was announced before or the payment is no longer pending.
   */
  async announcePaymentFailure(payment: PlanPaymentRecord, outbox: PlanBillingOutboxItem): Promise<boolean> {
    try {
      await this.transactWrite({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: this.getTableName(),
              Key: paymentKey(payment.planId, payment.paymentId),
              ConditionExpression: '#status = :pending',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':pending': 'PENDING' },
            },
          },
          { Put: { TableName: this.getTableName(), Item: outbox, ConditionExpression: 'attribute_not_exists(PK)' } },
        ],
      });
      return true;
    } catch (error) {
      if (error instanceof ConditionalWriteConflictError) return false;
      throw error;
    }
  }

  async savePayment(record: PlanPaymentRecord): Promise<PlanPaymentRecord> {
    await this.put(this.getTableName(), toPaymentItem(record));
    return record;
  }

  // --- Package visits ----------------------------------------------------

  async listVisits(planId: string, options: { consistent?: boolean } = {}): Promise<PackageVisitRecord[]> {
    const params: QueryCommandInput = {
      TableName: this.getTableName(),
      ...(options.consistent ? { ConsistentRead: true } : {}),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': `CUSTOMER_PLAN#${planId}`,
        ':prefix': 'VISIT#',
      },
      ScanIndexForward: true,
    };
    const items = await this.queryAll<PackageVisitDdbItem>(params);
    return items.map(toVisitRecord);
  }

  async listVisitsPage(
    planId: string,
    options: { limit: number; exclusiveStartKey?: Record<string, unknown> },
  ): Promise<{ items: PackageVisitRecord[]; lastEvaluatedKey?: Record<string, unknown> }> {
    const page = await this.queryPage<PackageVisitDdbItem>({
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': `CUSTOMER_PLAN#${planId}`,
        ':prefix': 'VISIT#',
      },
      ScanIndexForward: true,
      Limit: options.limit,
      ...(options.exclusiveStartKey
        ? { ExclusiveStartKey: options.exclusiveStartKey }
        : {}),
    });
    return {
      items: page.items.map(toVisitRecord),
      ...(page.lastEvaluatedKey ? { lastEvaluatedKey: page.lastEvaluatedKey } : {}),
    };
  }

  async getVisit(planId: string, visitId: string): Promise<PackageVisitRecord | null> {
    const byGsi = await this.getVisitById(visitId);
    if (byGsi) {
      return byGsi.planId === planId ? byGsi : null;
    }
    // Fallback for pre-GSI rows: scan plan visits (bounded).
    const visits = await this.listVisits(planId);
    return visits.find((visit) => visit.visitId === visitId) ?? null;
  }

  /** Strongly consistent base-table read when the plan and ordinal are known (fence checks). */
  async getVisitByKey(planId: string, ordinal: number, visitId: string): Promise<PackageVisitRecord | null> {
    const item = await this.get<PackageVisitDdbItem>(
      this.getTableName(),
      { PK: `CUSTOMER_PLAN#${planId}`, SK: visitSk({ ordinal, visitId }) },
      { consistent: true },
    );
    return item ? toVisitRecord(item) : null;
  }

  /** Access pattern: visit by id via GSI2. */
  async getVisitById(visitId: string): Promise<PackageVisitRecord | null> {
    const params: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :gsi2pk AND GSI2SK = :gsi2sk',
      ExpressionAttributeValues: {
        ':gsi2pk': `VISIT#${visitId}`,
        ':gsi2sk': 'META',
      },
      Limit: 1,
    };
    const items = await this.queryAll<PackageVisitDdbItem>(params);
    return items[0] ? toVisitRecord(items[0]) : null;
  }

  /**
   * Vendor scheduled visits operationally expected on a civil date.
   * GSI3 holds exact-slot rows and range rows indexed under scheduleStartDate.
   * A bounded GSI1 lookback (max commitment window − 1) finds range commitments
   * whose start is earlier than `date` but whose end still covers it.
   */
  async listVendorVisitsForDate(vendorId: string, date: string): Promise<PackageVisitRecord[]> {
    const gsi3Params: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: 'GSI3',
      KeyConditionExpression: 'GSI3PK = :gsi3pk AND begins_with(GSI3SK, :prefix)',
      ExpressionAttributeValues: {
        ':gsi3pk': `VENDOR#${vendorId}#DATE#${date}`,
        ':prefix': 'VISIT#',
      },
      ScanIndexForward: true,
    };
    const fromGsi3 = (await this.queryAll<PackageVisitDdbItem>(gsi3Params)).map(toVisitRecord);

    const lookbackStart = addCalendarDays(date, -(MAX_RANGE_SCHEDULE_DAYS - 1));
    const gsi1Params: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK BETWEEN :from AND :to',
      ExpressionAttributeValues: {
        ':pk': `VENDOR#${vendorId}`,
        ':from': `VISIT#${lookbackStart}`,
        ':to': `VISIT#${date}#\uffff`,
      },
      ScanIndexForward: true,
    };
    const fromGsi1 = (await this.queryAll<PackageVisitDdbItem>(gsi1Params))
      .map(toVisitRecord)
      .filter((visit) => visitCoversDate(visit, date));

    return [...new Map([...fromGsi3, ...fromGsi1].map((visit) => [visit.visitId, visit])).values()];
  }

  /**
   * One schedule timezone sample for operations summary when the requested range
   * has no dated rows. Uses a civil-date GSI1 range so VISIT#UNSCHEDULED#... keys
   * (lexically after YYYY-MM-DD) cannot crowd out scheduled samples.
   */
  async sampleVendorVisitTimezone(vendorId: string): Promise<string | undefined> {
    const params: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK BETWEEN :from AND :to',
      ExpressionAttributeValues: {
        ':pk': `VENDOR#${vendorId}`,
        ':from': 'VISIT#1970-01-01',
        ':to': 'VISIT#9999-12-31#\uffff',
      },
      ScanIndexForward: false,
      Limit: 25,
    };
    const page = await this.queryPage<PackageVisitDdbItem>(params);
    for (const item of page.items) {
      if (item.status === 'UNSCHEDULED') continue;
      if (!item.schedule?.date && !item.scheduleStartDate) continue;
      const timezone = item.schedule?.timezone?.trim() || item.visitWindowSnapshot?.timezone?.trim();
      if (timezone) return timezone;
    }
    return undefined;
  }

  /**
   * Vendor package-visit work queue.
   *
   * Access patterns:
   * - No dates → GSI1 `VENDOR#{vendorId}` / begins_with `VISIT#` (scheduled + UNSCHEDULED).
   *   Optional status=UNSCHEDULED narrows to `VISIT#UNSCHEDULED#`.
   * - Single day → GSI3 `VENDOR#{vendorId}#DATE#{date}` (scheduled for that civil day).
   * - Inclusive range → GSI1 BETWEEN dated `VISIT#` keys (UNSCHEDULED is outside the range).
   */
  async queryVendorPackageVisits(input: {
    vendorId: string;
    fromDate?: string;
    toDate?: string;
    status?: string;
    limit: number;
    exclusiveStartKey?: Record<string, unknown>;
  }): Promise<{ items: PackageVisitPageRow[]; lastEvaluatedKey?: Record<string, unknown> }> {
    const dateScoped = Boolean(input.fromDate && input.toDate);
    const singleDay = dateScoped && input.fromDate === input.toDate;
    const unscheduledOnly = !dateScoped && input.status === 'UNSCHEDULED';

    let params: QueryCommandInput;
    let resume: (item: PackageVisitDdbItem) => Record<string, unknown>;

    if (!dateScoped) {
      params = {
        TableName: this.getTableName(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': `VENDOR#${input.vendorId}`,
          ':prefix': unscheduledOnly ? 'VISIT#UNSCHEDULED#' : 'VISIT#',
        },
        ScanIndexForward: true,
        Limit: input.limit,
        ...(input.exclusiveStartKey ? { ExclusiveStartKey: input.exclusiveStartKey } : {}),
      };
      resume = gsi1ResumeKey;
    } else if (singleDay) {
      params = {
        TableName: this.getTableName(),
        IndexName: 'GSI3',
        KeyConditionExpression: 'GSI3PK = :pk AND begins_with(GSI3SK, :prefix)',
        ExpressionAttributeValues: {
          ':pk': `VENDOR#${input.vendorId}#DATE#${input.fromDate}`,
          ':prefix': 'VISIT#',
        },
        ScanIndexForward: true,
        Limit: input.limit,
        ...(input.exclusiveStartKey ? { ExclusiveStartKey: input.exclusiveStartKey } : {}),
      };
      resume = gsi3ResumeKey;
    } else {
      // Expand start lookback so range commitments that began before fromDate
      // but still overlap the requested window remain visible.
      const rangeFrom = addCalendarDays(input.fromDate!, -(MAX_RANGE_SCHEDULE_DAYS - 1));
      params = {
        TableName: this.getTableName(),
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':pk': `VENDOR#${input.vendorId}`,
          ':from': `VISIT#${rangeFrom}`,
          ':to': `VISIT#${input.toDate}#\uffff`,
        },
        ScanIndexForward: true,
        Limit: input.limit,
        ...(input.exclusiveStartKey ? { ExclusiveStartKey: input.exclusiveStartKey } : {}),
      };
      resume = gsi1ResumeKey;
    }

    const page = await this.queryPage<PackageVisitDdbItem>(params);
    return {
      items: page.items.map((item) => ({
        record: toVisitRecord(item),
        resumeKey: resume(item),
      })),
      ...(page.lastEvaluatedKey ? { lastEvaluatedKey: page.lastEvaluatedKey } : {}),
    };
  }

  /** @deprecated Prefer queryVendorPackageVisits — kept for call-site clarity during migrate. */
  async queryVendorScheduledVisits(input: {
    vendorId: string;
    fromDate: string;
    toDate: string;
    limit: number;
    exclusiveStartKey?: Record<string, unknown>;
  }): Promise<{ items: PackageVisitPageRow[]; lastEvaluatedKey?: Record<string, unknown> }> {
    return this.queryVendorPackageVisits(input);
  }

  /**
   * Creates visit rows + INITIALIZED assignment-history items idempotently.
   * Chunks TransactWrite so visit+history pairs stay within the 25-item limit.
   * Conditional puts so payment retries do not duplicate visits or history.
   */
  async createVisitsIfAbsent(visits: PackageVisitRecord[]): Promise<PackageVisitRecord[]> {
    if (visits.length === 0) return visits;
    const existing = await this.listVisits(visits[0].planId);
    // Ordinals are deterministic per plan; visit IDs are not. Fill only missing
    // ordinals so an interrupted earlier write is completed instead of accepted.
    const present = new Set(existing.map((visit) => visit.ordinal));
    const missing = visits.filter((visit) => !present.has(visit.ordinal));
    if (missing.length === 0) return existing;

    // Each visit Put + history Put = 2 items; stay under DynamoDB's 25-item cap.
    const pairChunkSize = 12;
    for (let i = 0; i < missing.length; i += pairChunkSize) {
      const chunk = missing.slice(i, i + pairChunkSize);
      const transactItems = chunk.flatMap((visit) => {
        const history = buildInitializedAssignmentHistory(visit);
        return [
          {
            Put: {
              TableName: this.getTableName(),
              Item: toVisitItem(visit),
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
          {
            Put: {
              TableName: this.getTableName(),
              Item: toAssignmentHistoryItem(history),
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
        ];
      });
      await this.transactWrite({ TransactItems: transactItems });
    }
    return [...existing, ...missing].sort((a, b) => a.ordinal - b.ordinal);
  }

  async listAssignmentHistory(visitId: string): Promise<PackageVisitAssignmentHistoryRecord[]> {
    const params: QueryCommandInput = {
      TableName: this.getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
      ExpressionAttributeValues: {
        ':pk': `VISIT#${visitId}`,
        ':prefix': 'ASSIGNMENT_HISTORY#',
      },
      ScanIndexForward: true,
    };
    const items = await this.queryAll<PackageVisitAssignmentHistoryDdbItem>(params);
    return items.map(toAssignmentHistoryRecord);
  }

  /**
   * Atomically updates the visit's current assignment and appends one history item.
   * History Put uses attribute_not_exists so retried eventIds cannot duplicate.
   */
  async saveVisitAssignmentWithHistory(input: {
    next: PackageVisitRecord;
    expectedVersion: number;
    fromStatus?: 'UNSCHEDULED' | 'SCHEDULED';
    history: PackageVisitAssignmentHistoryRecord;
    outbox?: PackageVisitOutboxItem[];
  }): Promise<void> {
    const visitPut = input.fromStatus
      ? {
        Put: {
          TableName: this.getTableName(),
          Item: toVisitItem(input.next),
          ConditionExpression: 'version = :expectedVersion AND #status = :fromStatus',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':expectedVersion': input.expectedVersion,
            ':fromStatus': input.fromStatus,
          },
        },
      }
      : {
        Put: {
          TableName: this.getTableName(),
          Item: toVisitItem(input.next),
          ConditionExpression: 'version = :expectedVersion',
          ExpressionAttributeValues: {
            ':expectedVersion': input.expectedVersion,
          },
        },
      };
    await this.transactWrite({
      TransactItems: [
        visitPut,
        {
          Put: {
            TableName: this.getTableName(),
            Item: toAssignmentHistoryItem(input.history),
            ConditionExpression: 'attribute_not_exists(PK)',
          },
        },
        ...this.visitOutboxPut(input.outbox),
      ],
    });
  }

  /**
   * Bulk schedule-and-assign with one history item per visit in the same transaction.
   * At most 12 visit updates, so visits, history, outbox rows and the idempotency record stay
   * well inside the 100-item transaction limit.
   */
  async saveScheduleAssignmentsWithHistory(input: {
    updates: Array<{
      next: PackageVisitRecord;
      expectedVersion: number;
      fromStatus: 'UNSCHEDULED' | 'SCHEDULED';
      history: PackageVisitAssignmentHistoryRecord;
      outbox?: PackageVisitOutboxItem[];
    }>;
    idempotency?: VisitScheduleIdempotencyItem;
  }): Promise<void> {
    if (input.updates.length === 0 && !input.idempotency) return;
    const visitAndHistory = input.updates.flatMap((update) => [
      {
        Put: {
          TableName: this.getTableName(),
          Item: toVisitItem(update.next),
          ConditionExpression: 'version = :expectedVersion AND #status = :fromStatus',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':expectedVersion': update.expectedVersion,
            ':fromStatus': update.fromStatus,
          },
        },
      },
      {
        Put: {
          TableName: this.getTableName(),
          Item: toAssignmentHistoryItem(update.history),
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
      ...this.visitOutboxPut(update.outbox),
    ]);
    const idempotencyItems = input.idempotency
      ? [{
        Put: {
          TableName: this.getTableName(),
          Item: input.idempotency,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      }]
      : [];
    await this.transactWrite({
      TransactItems: [...visitAndHistory, ...idempotencyItems],
    });
  }

  async getScheduleIdempotency(
    vendorId: string,
    idempotencyKey: string,
  ): Promise<VisitScheduleIdempotencyItem | null> {
    return this.get<VisitScheduleIdempotencyItem>(this.getTableName(), {
      PK: `VISIT_SCHEDULE_IDEMPOTENCY#${vendorId}#${idempotencyKey}`,
      SK: 'IDEMPOTENCY',
    });
  }

  /** `outbox` commits with the visit, so an event exists exactly when the change does. */
  async saveVisit(
    next: PackageVisitRecord,
    expectedVersion: number,
    ...outbox: PackageVisitOutboxItem[]
  ): Promise<PackageVisitRecord> {
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toVisitItem(next),
            ConditionExpression: 'version = :expectedVersion',
            ExpressionAttributeValues: { ':expectedVersion': expectedVersion },
          },
        },
        ...this.visitOutboxPut(outbox),
      ],
    });
    return next;
  }

  /**
   * Writes every visit in one TransactWrite. A version or status mismatch fails the whole group.
   * Callers keep the batch at or below the DynamoDB transaction item limit.
   * Requires the persisted row to already be SCHEDULED (crew-only updates).
   */
  async saveVisits(updates: Array<{ next: PackageVisitRecord; expectedVersion: number }>): Promise<void> {
    if (updates.length === 0) return;
    await this.transactWrite({
      TransactItems: updates.map((update) => ({
        Put: {
          TableName: this.getTableName(),
          Item: toVisitItem(update.next),
          ConditionExpression: 'version = :expectedVersion AND #status = :scheduled',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':expectedVersion': update.expectedVersion,
            ':scheduled': 'SCHEDULED',
          },
        },
      })),
    });
  }

  /**
   * Completes a visit and updates the parent plan progress atomically.
   * Idempotent: if entitlementConsumed is already true, only the visit write is attempted
   * with the caller's expected version (replay returns conflict → caller reloads).
   */
  async completeVisitAndUpdatePlan(input: {
    visit: PackageVisitRecord;
    expectedVisitVersion: number;
    plan: CustomerPlanRecord;
    expectedPlanVersion: number;
    outbox?: PackageVisitOutboxItem;
  }): Promise<{ visit: PackageVisitRecord; plan: CustomerPlanRecord }> {
    await this.transactWrite({
      TransactItems: [
        {
          Put: {
            TableName: this.getTableName(),
            Item: toVisitItem(input.visit),
            ConditionExpression: 'version = :expectedVisitVersion AND (attribute_not_exists(entitlementConsumed) OR entitlementConsumed = :false)',
            ExpressionAttributeValues: {
              ':expectedVisitVersion': input.expectedVisitVersion,
              ':false': false,
            },
          },
        },
        {
          Put: {
            TableName: this.getTableName(),
            Item: toPlanItem(input.plan),
            ConditionExpression: 'version = :expectedPlanVersion',
            ExpressionAttributeValues: { ':expectedPlanVersion': input.expectedPlanVersion },
          },
        },
        ...this.visitOutboxPut(input.outbox ? [input.outbox] : []),
      ],
    });
    return { visit: input.visit, plan: input.plan };
  }

  private visitOutboxPut(outbox: PackageVisitOutboxItem[] = []) {
    return outbox.map((Item) => ({
      Put: { TableName: this.getTableName(), Item, ConditionExpression: 'attribute_not_exists(PK)' },
    }));
  }

  /**
   * Scheduled package visits for one civil date on GSI4.
   * communityId and visitWindowId are key prefixes. Vendor and status stay filters.
   */
  async queryOpsSchedule(input: {
    date: string;
    communityId?: string;
    visitWindowId?: string;
    limit: number;
    exclusiveStartKey?: Record<string, unknown>;
  }): Promise<{ items: PackageVisitPageRow[]; lastEvaluatedKey?: Record<string, unknown> }> {
    const prefix = input.communityId
      ? `${input.communityId}#${input.visitWindowId ? `${input.visitWindowId}#` : ''}`
      : undefined;
    const params: QueryCommandInput = {
      TableName: this.getTableName(),
      IndexName: 'GSI4',
      KeyConditionExpression: prefix
        ? 'GSI4PK = :pk AND begins_with(GSI4SK, :prefix)'
        : 'GSI4PK = :pk',
      ExpressionAttributeValues: {
        ':pk': `OPS_SCHEDULE#${input.date}`,
        ...(prefix ? { ':prefix': prefix } : {}),
      },
      Limit: input.limit,
      ...(input.exclusiveStartKey ? { ExclusiveStartKey: input.exclusiveStartKey } : {}),
      ScanIndexForward: true,
    };
    const page = await this.queryPage<PackageVisitDdbItem>(params);
    return {
      items: page.items.map((item) => ({ record: toVisitRecord(item), resumeKey: gsi4ResumeKey(item) })),
      lastEvaluatedKey: page.lastEvaluatedKey,
    };
  }
}

function planKey(planId: string) {
  return { PK: `CUSTOMER_PLAN#${planId}`, SK: `PLAN#${planId}` };
}

function paymentKey(planId: string, paymentId: string) {
  return { PK: `CUSTOMER_PLAN#${planId}`, SK: `PAYMENT#${paymentId}` };
}

export function toPlanItemForCheckout(record: CustomerPlanRecord): CustomerPlanDdbItem {
  return toPlanItem(record);
}

export function toVisitItemForCheckout(record: PackageVisitRecord): PackageVisitDdbItem {
  return toVisitItem(record);
}

function toPlanItem(record: CustomerPlanRecord): CustomerPlanDdbItem {
  return {
    ...planKey(record.planId),
    GSI1PK: `CUSTOMER#${record.customerId}`,
    GSI1SK: `PLAN#${record.createdAt}#${record.planId}`,
    GSI2PK: 'PLAN_LIST',
    GSI2SK: `PLAN#${record.createdAt}#${record.planId}`,
    entityType: 'CustomerPlan',
    ...record,
  };
}

const SWITCH_NOTICE_DUE_PK = 'SWITCH_NOTICE_DUE';

/** A switch that was asked for and whose customer has not been told yet that it can be paid. */
export interface SwitchNotice {
  planId: string;
  requestedAt: string;
  nextActionAt: string;
}

export interface SwitchNoticeItem extends SwitchNotice {
  PK: string;
  SK: string;
  GSI2PK: string;
  GSI2SK: string;
  entityType: 'PlanSwitchNotice';
}

export function switchNoticeItem(notice: SwitchNotice): SwitchNoticeItem {
  return {
    PK: `CUSTOMER_PLAN#${notice.planId}`,
    SK: `SWITCH_NOTICE#${notice.requestedAt}`,
    GSI2PK: SWITCH_NOTICE_DUE_PK,
    GSI2SK: `${notice.nextActionAt}#${notice.planId}`,
    entityType: 'PlanSwitchNotice',
    ...notice,
  };
}

/** Used-up quotes stay readable for a day of support queries; `validUntil` is the business expiry. */
const QUOTE_CLEANUP_SECONDS = 86_400;

function quoteKey(quoteId: string) {
  return { PK: `PLAN_QUOTE#${quoteId}`, SK: 'PLAN_QUOTE' };
}

function toPlanRecord(item: CustomerPlanDdbItem): CustomerPlanRecord {
  const {
    PK: _pk,
    SK: _sk,
    GSI1PK: _g1pk,
    GSI1SK: _g1sk,
    GSI2PK: _g2pk,
    GSI2SK: _g2sk,
    entityType: _entityType,
    ...record
  } = item;
  return record;
}

function planListResumeKey(item: CustomerPlanDdbItem): Record<string, unknown> {
  return {
    PK: item.PK,
    SK: item.SK,
    GSI2PK: item.GSI2PK,
    GSI2SK: item.GSI2SK,
  };
}

function toPaymentItem(record: PlanPaymentRecord): PlanPaymentDdbItem {
  return {
    ...paymentKey(record.planId, record.paymentId),
    GSI1PK: `CUSTOMER#${record.customerId}`,
    GSI1SK: `PLAN_PAYMENT#${record.createdAt}#${record.paymentId}`,
    entityType: 'CustomerPlanPayment',
    ...record,
  };
}

function toPaymentRecord(item: PlanPaymentDdbItem): PlanPaymentRecord {
  const { PK: _pk, SK: _sk, GSI1PK: _g1pk, GSI1SK: _g1sk, entityType: _entityType, activationLeaseUntil: _lease, ...record } = item;
  return record;
}

/** Three digits sort up to 999. Later ordinals of a long-lived plan follow after `~`, which sorts behind every digit. */
export function visitSk(visit: Pick<PackageVisitRecord, 'ordinal' | 'visitId'>): string {
  const ordinal = visit.ordinal > 999 ? `~${String(visit.ordinal).padStart(6, '0')}` : String(visit.ordinal).padStart(3, '0');
  return `VISIT#${ordinal}#${visit.visitId}`;
}

function toVisitItem(record: PackageVisitRecord): PackageVisitDdbItem {
  const indexDate = visitIndexDate(record);
  const startTime = record.schedule?.startTime ?? '00:00';
  const scheduled = Boolean(indexDate) && record.status !== 'UNSCHEDULED';
  const item: PackageVisitDdbItem = {
    PK: `CUSTOMER_PLAN#${record.planId}`,
    SK: visitSk(record),
    GSI1PK: `VENDOR#${record.vendorId}`,
    GSI1SK: `VISIT#${scheduled ? indexDate : 'UNSCHEDULED'}#${startTime}#${record.visitId}`,
    GSI2PK: `VISIT#${record.visitId}`,
    GSI2SK: 'META',
    entityType: 'PackageVisit',
    ...record,
  };
  // GSI3 is the vendor/date work index for day lists.
  // Range commitments are indexed under scheduleStartDate; readers overlap-query
  // via GSI1 lookback so every day in the window remains discoverable.
  // Omit attributes on Put so DynamoDB drops stale GSI3 entries (e.g. cancel).
  if (scheduled && indexDate) {
    item.GSI3PK = `VENDOR#${record.vendorId}#DATE#${indexDate}`;
    item.GSI3SK = `VISIT#${startTime}#${record.visitId}`;
  }
  const opsIndex = opsScheduleIndex(record);
  if (opsIndex) {
    item.GSI4PK = opsIndex.GSI4PK;
    item.GSI4SK = opsIndex.GSI4SK;
  }
  return item;
}

/** Cross-vendor dispatch and demand. One partition per civil date (start of commitment). */
export function opsScheduleIndex(
  record: Pick<
    PackageVisitRecord,
    'schedule' | 'scheduleStartDate' | 'status' | 'communityId' | 'visitWindowId' | 'vendorId' | 'visitId'
  >,
): { GSI4PK: string; GSI4SK: string } | undefined {
  const date = visitIndexDate(record as PackageVisitRecord);
  if (!date || record.status === 'UNSCHEDULED') return undefined;
  const communityId = record.communityId?.trim() || '_';
  const visitWindowId = record.visitWindowId?.trim() || '_';
  const startTime = record.schedule?.startTime ?? '00:00';
  return {
    GSI4PK: `OPS_SCHEDULE#${date}`,
    GSI4SK: `${communityId}#${visitWindowId}#${record.vendorId}#${record.status}#${startTime}#${record.visitId}`,
  };
}

export interface PackageVisitPageRow {
  record: PackageVisitRecord;
  resumeKey: Record<string, unknown>;
}

function gsi1ResumeKey(item: PackageVisitDdbItem): Record<string, unknown> {
  return {
    PK: item.PK,
    SK: item.SK,
    GSI1PK: item.GSI1PK,
    GSI1SK: item.GSI1SK,
  };
}

function gsi3ResumeKey(item: PackageVisitDdbItem): Record<string, unknown> {
  return {
    PK: item.PK,
    SK: item.SK,
    GSI3PK: item.GSI3PK,
    GSI3SK: item.GSI3SK,
  };
}

function gsi4ResumeKey(item: PackageVisitDdbItem): Record<string, unknown> {
  return {
    PK: item.PK,
    SK: item.SK,
    GSI4PK: item.GSI4PK,
    GSI4SK: item.GSI4SK,
  };
}

function toVisitRecord(item: PackageVisitDdbItem): PackageVisitRecord {
  const {
    PK: _pk,
    SK: _sk,
    GSI1PK: _g1pk,
    GSI1SK: _g1sk,
    GSI2PK: _g2pk,
    GSI2SK: _g2sk,
    GSI3PK: _g3pk,
    GSI3SK: _g3sk,
    GSI4PK: _g4pk,
    GSI4SK: _g4sk,
    entityType: _entityType,
    ...record
  } = item;
  return record;
}

function assignmentHistoryKey(visitId: string, eventId: string) {
  return { PK: `VISIT#${visitId}`, SK: `ASSIGNMENT_HISTORY#${eventId}` };
}

export interface VisitScheduleIdempotencyItem {
  PK: string;
  SK: string;
  vendorId: string;
  idempotencyKey: string;
  requestHash: string;
  result: Record<string, unknown>;
  entityType: 'VisitScheduleIdempotency';
  createdAt: string;
}

export function buildScheduleIdempotencyItem(input: {
  vendorId: string;
  idempotencyKey: string;
  requestHash: string;
  result: Record<string, unknown>;
  createdAt: string;
}): VisitScheduleIdempotencyItem {
  return {
    PK: `VISIT_SCHEDULE_IDEMPOTENCY#${input.vendorId}#${input.idempotencyKey}`,
    SK: 'IDEMPOTENCY',
    vendorId: input.vendorId,
    idempotencyKey: input.idempotencyKey,
    requestHash: input.requestHash,
    result: input.result,
    entityType: 'VisitScheduleIdempotency',
    createdAt: input.createdAt,
  };
}

export function buildInitializedAssignmentHistory(
  visit: PackageVisitRecord,
): PackageVisitAssignmentHistoryRecord {
  return {
    visitId: visit.visitId,
    planId: visit.planId,
    vendorId: visit.vendorId,
    eventId: 'INITIALIZED',
    event: 'INITIALIZED',
    at: visit.createdAt,
    by: 'system',
    to: currentAssignmentSnapshot(visit),
  };
}

export function toAssignmentHistoryItem(
  record: PackageVisitAssignmentHistoryRecord,
): PackageVisitAssignmentHistoryDdbItem {
  return {
    ...assignmentHistoryKey(record.visitId, record.eventId),
    entityType: 'PackageVisitAssignmentHistory',
    ...record,
  };
}

function toAssignmentHistoryRecord(
  item: PackageVisitAssignmentHistoryDdbItem,
): PackageVisitAssignmentHistoryRecord {
  const { PK: _pk, SK: _sk, entityType: _entityType, ...record } = item;
  return record;
}

let repository: CustomerPlansRepository;

export function getCustomerPlansRepository() {
  if (!repository) repository = new CustomerPlansRepository();
  return repository;
}
