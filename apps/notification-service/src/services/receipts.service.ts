import { createLogger } from '@api-hub/observability';

import { DELIVERY_STATUS, DUE_SHARD_COUNT, NOTIFICATION_APP } from '../domain/constants';
import { getPushProvider } from '../providers';
import { RECEIPT_OUTCOME, type PushProvider, type PushReceipt } from '../providers/push-provider';
import { getDispatchRepository, type DispatchRepository } from '../repositories/dispatch.repository';
import { getInstallationsRepository, type InstallationsRepository } from '../repositories/installations.repository';
import type { DeliveryRecord } from '../types/records';
import { RECEIPT_DELAY_MS } from './delivery.service';

const logger = createLogger({ service: 'notification-receipts-service', redactPII: true });

const PAGE_SIZE = 300;
/** The provider keeps receipts for about a day; after that the outcome cannot be learned. */
const RECEIPT_LIFETIME_MS = 23 * 60 * 60 * 1000;

/** Learns whether accepted pushes reached FCM or APNs. It never causes another send. */
export class ReceiptsService {
  constructor(
    private readonly dispatch: DispatchRepository = getDispatchRepository(),
    private readonly installations: InstallationsRepository = getInstallationsRepository(),
    private readonly provider: PushProvider = getPushProvider(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async pollDue(): Promise<{ checked: number }> {
    const now = this.clock();
    let checked = 0;
    for (let shard = 0; shard < DUE_SHARD_COUNT; shard += 1) {
      const due = await this.dispatch.dueReceipts(shard, now.toISOString(), PAGE_SIZE);
      for (const appId of Object.values(NOTIFICATION_APP)) {
        const records = due.filter((record) => record.appId === appId && record.ticketId);
        if (records.length === 0) continue;
        const receipts = await this.provider.getReceipts(appId, records.map((record) => record.ticketId as string));
        for (const record of records) await this.apply(record, receipts.get(record.ticketId as string), now);
        checked += records.length;
      }
    }
    logger.info({ event: 'receipts_polled', checked });
    return { checked };
  }

  private async apply(record: DeliveryRecord, receipt: PushReceipt | undefined, now: Date): Promise<void> {
    const nowIso = now.toISOString();
    if (!receipt) {
      const age = now.getTime() - Date.parse(record.acceptedAt ?? record.createdAt);
      if (age >= RECEIPT_LIFETIME_MS) await this.dispatch.finishDelivery(record, DELIVERY_STATUS.UNKNOWN, nowIso);
      else await this.dispatch.deferReceipt(record, new Date(now.getTime() + RECEIPT_DELAY_MS).toISOString(), nowIso);
      return;
    }
    if (receipt.outcome === RECEIPT_OUTCOME.HANDED_OFF) {
      await this.dispatch.finishDelivery(record, DELIVERY_STATUS.HANDED_OFF, nowIso);
      return;
    }
    logger.warn({
      event: 'push_receipt_failed',
      notificationId: record.notificationId,
      outcome: receipt.outcome,
      errorCode: receipt.errorCode,
    });
    await this.dispatch.finishDelivery(record, DELIVERY_STATUS.FAILED, nowIso, { errorCode: receipt.errorCode });
    if (receipt.outcome === RECEIPT_OUTCOME.INVALID_DEVICE) {
      await this.installations.disableToken(record.appId, record.installationId, record.tokenGeneration);
    }
  }
}
